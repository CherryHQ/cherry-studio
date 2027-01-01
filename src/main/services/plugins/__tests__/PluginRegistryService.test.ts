import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { application } from '@application'
import {
  defineEvents,
  MAX_PLUGIN_SETTING_KEY_LENGTH,
  PluginError,
  PluginErrorCode,
  type StandardSchemaV1
} from '@cherrystudio/plugin-sdk'
import {
  type CallContext,
  defineCollectorHook,
  defineEvent,
  defineProvider,
  defineServerPlugin,
  implement,
  oc,
  QueryObserver,
  type ServerPluginContext,
  type SurfaceProvider
} from '@cherrystudio/plugin-sdk/server'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { pluginTable } from '@data/db/schemas/plugin'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { BaseService, Emitter } from '@main/core/lifecycle'
import { PluginManagerService } from '@main/features/plugins'
import { officialAccess } from '@main/features/plugins/package/official/access'
import { pluginHandlers } from '@main/ipc/handlers/plugin'
import { pluginUiSharedCacheEntryKey } from '@shared/data/cache/pluginCacheKey'
import { pluginRequestSchemas } from '@shared/ipc/schemas/plugin'

import { PLUGIN_PERSIST_CACHE_FILE } from '../pluginPersistCache'
import { PluginRegistryService } from '../PluginRegistryService'
import * as registerBuiltinPlugins from '../registerBuiltinPlugins'

interface FixtureDemoProvider {
  readonly id: string
  readonly label: string
}

const fixtureDemoProviderToken = defineProvider<FixtureDemoProvider>('fixture.demo')

const demoContextHook = defineCollectorHook<{ target: string }, { id: string; content: string }>('fixture.context')

const pingContract = {
  ping: oc.input(z.object({ value: z.string() })).output(z.object({ reply: z.string() })),
  waitForever: oc.input(z.void())
}

describe('PluginRegistryService', () => {
  let service: PluginRegistryService
  let broadcastSpy: ReturnType<typeof vi.fn>
  let send: ReturnType<typeof vi.fn>
  let tempRoot: string

  beforeEach(() => {
    BaseService.resetInstances()
    MockMainCacheServiceUtils.resetMocks()
    broadcastSpy = vi.fn()
    send = vi.fn()
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-registry-test-'))
    const container = application.getContainer()
    vi.spyOn(application, 'get').mockImplementation((name: string) => {
      if (name === 'PluginRegistryService') return service
      if (name === 'IpcApiService') {
        return { broadcast: broadcastSpy, send } as any
      }
      return container.get(name)
    })
    vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
      const base =
        key === 'feature.plugins.cache'
          ? path.join(tempRoot, 'cache')
          : key === 'feature.plugins.data'
            ? path.join(tempRoot, 'data')
            : key === 'feature.plugins.user_assets'
              ? path.join(tempRoot, 'user-assets')
              : path.join(tempRoot, key)
      return filename ? path.join(base, filename) : base
    })
    service = new PluginRegistryService()
    service.registerProtectedDataPathsProvider(() => [])
  })

  function managerFor(pluginId: string) {
    vi.spyOn(registerBuiltinPlugins, 'getBuiltinServerPlugins').mockReturnValue([defineServerPlugin({ id: pluginId })])
    return new PluginManagerService()
  }

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  function mockSurfaceWindows() {
    const destroyed = new Emitter<{ id: string }>()
    const reset = new Emitter<{ id: string }>()
    const pooled = new Emitter<{ id: string }>()
    const baseGet = vi.mocked(application.get).getMockImplementation()!
    vi.spyOn(application, 'get').mockImplementation((name) => {
      if (name === 'WindowManager')
        return {
          getWindow: () => ({ isDestroyed: () => false }),
          onWindowDestroyed: destroyed.event,
          onWindowRendererReset: reset.event,
          onWindowReleasedToPool: pooled.event
        } as never
      return baseGet(name)
    })
    return { reset, pooled }
  }

  it('disposes a package that declares a Worker but registers no surfaces', async () => {
    const teardown = vi.fn()
    const mod = defineServerPlugin({ id: 'cherry.example', setup: () => teardown })
    const workers = { protocol: 1 as const, digest: 'b'.repeat(128), summary: { id: 'list', source: 'void 0' } }
    await expect(service.preparePlugin(mod, 1, new AbortController().signal, undefined, workers)).rejects.toThrow(
      'Missing Worker contribution'
    )
    expect(service.getSurfaces(mod.id, 1)).toBeUndefined()
    expect(teardown).toHaveBeenCalledOnce()
  })

  it('rejects version controls without a router and disposes the incomplete activation', async () => {
    mockSurfaceWindows()
    const teardown = vi.fn()
    const mod = defineServerPlugin({
      id: 'cherry.example',
      setup(ctx) {
        ctx.registerSurfaces({
          declaration: { versionControl: { version: 1, branch: { id: 'status' } } },
          identity: async () => 'local',
          read: async () => ({ actions: [] })
        })
        return teardown
      }
    })
    await expect(service.preparePlugin(mod, 1, new AbortController().signal)).rejects.toThrow(
      'Missing version control RPC router'
    )
    expect(teardown).toHaveBeenCalledOnce()
  })

  it('keeps staged version controls private when the router is released before publication', async () => {
    mockSurfaceWindows()
    const activated = vi.fn()
    service.onDidActivate(activated)
    let release: () => void
    const mod = defineServerPlugin({
      id: 'cherry.example',
      setup(ctx) {
        const contract = implement({ ping: pingContract.ping }).$context<CallContext>()
        const router = ctx.registerRpcRouter(
          contract.router({ ping: contract.ping.handler(async () => ({ reply: 'ready' })) })
        )
        release = () => router.dispose()
        ctx.registerSurfaces({
          declaration: { versionControl: { version: 1, branch: { id: 'status' } } },
          identity: async () => 'local',
          read: async () => ({ actions: [] })
        })
      }
    })
    const prepared = await service.preparePlugin(mod, 1, new AbortController().signal)
    try {
      release!()
      expect(prepared.publish).toThrow('Missing version control RPC router')
      expect(activated).not.toHaveBeenCalled()
      expect(service.getSurfaces(mod.id, 1)).toBeUndefined()
    } finally {
      await prepared.dispose()
    }
  })

  it('notifies attached pages of semantic changes and cache clears, excluding progress and closed pages', async () => {
    mockSurfaceWindows()
    const id = 'cherry.changes'
    const events = defineEvents(id, { 'item.updated': { schema: z.object({ id: z.string() }) } })
    let ctx!: ServerPluginContext
    const mod = defineServerPlugin({
      id,
      setup(context) {
        ctx = context
        ctx.registerSurfaces({
          declaration: { launchpad: [{ id: 'items', route: 'list', titleKey: 'Items' }] },
          identity: async () => 'alice',
          read: async () => ({ actions: [] })
        })
      }
    })
    const life = new AbortController()
    const stage = await service.preparePlugin(mod, 1, life.signal, 'test')
    stage.publish(new Map())
    const publication = service.getSurfaces(id, 1)!
    const first = new AbortController()
    const notify1 = vi.fn()
    const notify2 = vi.fn()
    const page = { route: 'list', locale: 'en-us', target: {} }
    publication.trackPage(first.signal, notify1, page)
    publication.trackPage(life.signal, notify2, page)
    ctx.events.emit('progress', { percent: 25 })
    expect(notify1).not.toHaveBeenCalled()
    events.emit(ctx.events, 'item.updated', { id: 'entry' })
    expect(notify1).toHaveBeenCalledExactlyOnceWith()
    expect(notify2).toHaveBeenCalledExactlyOnceWith()
    first.abort()
    service.clearPluginCache(id)
    expect(notify1).toHaveBeenCalledOnce()
    expect(notify2).toHaveBeenCalledTimes(2)
    await stage.dispose()
  })

  it('routes a mutation to the matching document without exposing its target or refreshing a sibling', async () => {
    mockSurfaceWindows()
    const id = 'cherry.reviews'
    const events = defineEvents(id, { updated: { schema: z.object({ number: z.number() }) } })
    let ctx!: ServerPluginContext
    const mod = defineServerPlugin({
      id,
      setup(context) {
        ctx = context
        ctx.registerSurfaces({
          declaration: { summary: { id: 'reviews', labelKey: 'Reviews' }, panel: { id: 'review', titleKey: 'Review' } },
          identity: async () => 'alice',
          read: async () => ({ actions: [] }),
          shouldRefresh: (view, matches) =>
            'route' in view && matches(events.tokens.updated, ({ number }) => number === view.target.number)
        })
      }
    })
    const life = new AbortController()
    const stage = await service.preparePlugin(mod, 1, life.signal, 'test')
    stage.publish(new Map())
    const publication = service.getSurfaces(id, 1)!
    const changed = vi.fn()
    const other = vi.fn()
    publication.trackPage(life.signal, changed, { route: 'review', locale: 'en-us', target: { number: 42 } })
    publication.trackPage(new AbortController().signal, other, {
      route: 'review',
      locale: 'en-us',
      target: { number: 43 }
    })
    events.emit(ctx.events, 'updated', { number: 42 })
    expect(changed).toHaveBeenCalledExactlyOnceWith()
    expect(other).not.toHaveBeenCalled()
    service.clearPluginCache(id)
    expect(other).toHaveBeenCalledExactlyOnceWith()
    await stage.dispose()
  })

  it('refreshes only the subscribed session on a public branch change, never a private event or retired view', async () => {
    mockSurfaceWindows()
    const id = 'cherry.reviews'
    const owner = 'cherry.git'
    const change = defineEvent(owner, 'branch.changed', { visibility: 'public' })
    const foreign = defineEvent(owner, 'branch.changed')
    let git!: ServerPluginContext
    await service.registerPlugin(
      defineServerPlugin({
        id: owner,
        setup(ctx) {
          git = ctx
        }
      })
    )
    const mod = defineServerPlugin({
      id,
      setup(ctx) {
        ctx.registerSurfaces({
          declaration: { badge: { id: 'review', labelKey: 'Review' } },
          identity: async () => 'alice',
          read: async () => ({ actions: [] }),
          shouldRefresh: (_, matches) => matches(change)
        })
      }
    })
    const signal = new AbortController().signal
    const stage = await service.preparePlugin(mod, 1, signal)
    stage.publish(new Map())
    const publication = service.getSurfaces(id, 1)!
    const scope = { workspaceId: 'w', workspacePath: '/repo', environmentId: null, locale: 'en-us' }
    const first = { windowId: 'left', instance: 'first' }
    await publication.read(first, { ...scope, sessionId: 'a' }, signal)
    await publication.read({ windowId: 'right', instance: 'second' }, { ...scope, sessionId: 'b' }, signal)
    const scopeA = { sessionId: 'a', workspacePath: '/repo' }
    git.events.emit(foreign, {}, scopeA, { source: 'mutation' })
    expect(send).not.toHaveBeenCalled()
    git.events.emit(change, {}, scopeA)
    expect(send).toHaveBeenCalledExactlyOnceWith('left', 'plugin.surface.invalidate', {
      pluginId: id,
      generation: 1,
      instance: first.instance
    })
    publication.release(first)
    git.events.emit(change, {}, scopeA)
    expect(send).toHaveBeenCalledOnce()
    await stage.dispose()
  })

  it('publishes a surface only after commit and retires its window and generation through IPC', async () => {
    const id = 'cherry.demo'
    const { reset, pooled } = mockSurfaceWindows()
    const document = {
      summary: { elements: [{ type: 'Button' as const, id: 'first', props: { label: 'Open', actionRef: 'open' } }] },
      actions: [{ ref: 'open', route: 'detail', target: { number: 42 } }]
    }
    const read = vi.fn<SurfaceProvider['read']>(async () => document)
    const mod = defineServerPlugin({
      id,
      setup(ctx) {
        ctx.registerSurfaces({
          declaration: {
            summary: { id: 'list', labelKey: 'Rows' },
            panel: { id: 'page', titleKey: 'Review' }
          },
          identity: async () => 'alice',
          read
        })
      }
    })
    const signal = new AbortController().signal
    const stage = await service.preparePlugin(mod, 4, signal, 'test')
    const input = {
      pluginId: id,
      generation: 4,
      instance: crypto.randomUUID(),
      demand: ['summary' as const],
      scope: { sessionId: 's', workspaceId: 'work', environmentId: null, workspacePath: null, locale: 'en-us' }
    }
    const load = (senderId: string | null) => pluginHandlers['plugin.surface.read'](input, { senderId })
    await expect(load('primary')).rejects.toThrow()
    expect(read).not.toHaveBeenCalled()
    stage.publish(new Map())
    await expect(load(null)).rejects.toThrow()
    const view = await load('primary')
    expect(view.bindings).toEqual([{ kind: 'page', slot: 'summary', ref: 'open' }])
    await expect(load('other')).rejects.toThrow()
    const click = {
      pluginId: id,
      generation: 4,
      instance: input.instance,
      revision: view.revision,
      ref: 'open',
      slot: 'summary' as const
    }
    await expect(pluginHandlers['plugin.surface.invoke'](click, { senderId: 'other' })).rejects.toThrow()
    const result = await pluginHandlers['plugin.surface.invoke'](click, { senderId: 'primary' })
    if (result.kind !== 'page') throw new Error('Expected a page')
    const { token } = result
    const route = { kind: 'selection' as const, token, scope: input.scope }
    const open = () => service.getSurfaces(id, 4)!.openPage('primary', route, signal)
    await expect(open()).resolves.toMatchObject({ request: { target: { number: 42 } } })
    const resolve = (revision = view.revision) =>
      pluginHandlers['plugin.surface.invoke']({ ...click, revision }, { senderId: 'primary' })
    const gate = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<AbortSignal>()
    read.mockImplementationOnce(async (_scope, signal) => {
      entered.resolve(signal)
      await gate.promise
      return document
    })
    const pending = load('primary')
    const inFlight = await entered.promise
    reset.fire({ id: 'other' })
    expect(inFlight.aborted).toBe(false)
    reset.fire({ id: 'primary' })
    gate.resolve()
    await expect(pending).rejects.toThrow()
    expect(inFlight.aborted).toBe(true)
    await expect(open()).rejects.toThrow()
    await expect(resolve()).rejects.toThrow()
    const reloaded = await load('primary')
    pooled.fire({ id: 'primary' })
    await expect(resolve(reloaded.revision)).rejects.toThrow()
    await load('primary')
    await stage.dispose()
    await expect(load('primary')).rejects.toMatchObject({ code: PluginErrorCode.UNAVAILABLE })
    await expect(pluginHandlers['plugin.surface.invoke'](click, { senderId: 'primary' })).rejects.toMatchObject({
      code: PluginErrorCode.UNAVAILABLE
    })
    const replacement = await service.preparePlugin(mod, 6, signal, 'test')
    replacement.publish(new Map())
    await expect(load('primary')).rejects.toThrow()
    await expect(
      pluginHandlers['plugin.surface.read']({ ...input, generation: 6 }, { senderId: 'primary' })
    ).resolves.toMatchObject({ bindings: [{ kind: 'page', slot: 'summary', ref: 'open' }] })
    await replacement.dispose()
  })

  it('restores only the verified disk badge after a cold host restart and fences a cache clear', async () => {
    mockSurfaceWindows()
    const pluginId = 'fixture.badge'
    let identity = 'alice'
    const provider: SurfaceProvider = {
      declaration: { badge: { id: 'pr', labelKey: 'PR' } },
      identity: async () => identity,
      read: vi.fn<SurfaceProvider['read']>(async (_scope, _signal, reader) => {
        reader?.setBadgeCacheKey?.(identity)
        return { badge: { label: '#42', tone: 'neutral' }, actions: [] }
      })
    }
    const mod = defineServerPlugin({
      id: pluginId,
      setup: (ctx) => {
        ctx.registerSurfaces(provider)
      }
    })
    const signal = new AbortController().signal
    const activate = async () => {
      const stage = await service.preparePlugin(mod, 1, signal)
      stage.publish(new Map())
      return stage
    }
    const scope = { sessionId: 's', workspaceId: 'work', environmentId: null, workspacePath: null, locale: 'en-us' }
    const load = (instance = crypto.randomUUID(), requestId?: string) =>
      pluginHandlers['plugin.surface.read'](
        { pluginId, generation: 1, instance, demand: ['badge'], scope, requestId },
        { senderId: 'primary' }
      )
    const original = await activate()
    await load()
    await original.dispose()
    BaseService.resetInstances()
    service = new PluginRegistryService()
    const reopened = await activate()

    vi.mocked(provider.read).mockImplementationOnce(async (_scope, _signal, reader) => {
      reader?.setBadgeCacheKey?.(identity)
      return { badgeUnavailable: true, actions: [] }
    })
    await expect(load()).resolves.toMatchObject({ badgeUnavailable: true })

    const fresh = Promise.withResolvers<Awaited<ReturnType<SurfaceProvider['read']>>>()
    const verified = Promise.withResolvers<void>()
    vi.mocked(provider.read).mockImplementationOnce(async (_scope, _signal, reader) => {
      reader?.setBadgeCacheKey?.(identity)
      verified.resolve()
      return fresh.promise
    })
    const instance = crypto.randomUUID()
    const requestId = crypto.randomUUID()
    const restored = load(instance, requestId)
    await verified.promise
    expect(send).toHaveBeenLastCalledWith('primary', 'plugin.surface.badge_cached', {
      pluginId,
      generation: 1,
      instance,
      requestId,
      snapshot: { badge: { label: '#42', tone: 'neutral' }, expiresAt: expect.any(Number) }
    })
    service.clearPluginCacheStorage(pluginId)
    fresh.resolve({ badge: { label: '#43', tone: 'neutral' }, actions: [] })
    await restored
    const afterClear = crypto.randomUUID()
    await load(afterClear)
    expect(send).toHaveBeenLastCalledWith('primary', 'plugin.surface.badge_cached', {
      pluginId,
      generation: 1,
      instance: afterClear,
      snapshot: null
    })

    await reopened.dispose()
    BaseService.resetInstances()
    service = new PluginRegistryService()
    identity = 'bob'
    const changedAccount = await activate()
    const otherAccount = crypto.randomUUID()
    await load(otherAccount)
    expect(send).toHaveBeenLastCalledWith('primary', 'plugin.surface.badge_cached', {
      pluginId,
      generation: 1,
      instance: otherAccount,
      snapshot: null
    })
    await changedAccount.dispose()
  })

  it('keeps trial hooks, providers and writes private and fences a retired registration', async () => {
    const id = 'cherry.sample'
    let context!: ServerPluginContext
    const mod = defineServerPlugin({
      id,
      setup(ctx) {
        context = ctx
        ctx.hooks.tap(demoContextHook, async () => ({ id, content: 'ok' }))
        ctx.registerProvider(fixtureDemoProviderToken, { id: 'sample', label: 'Test' })
      }
    })
    const signal = new AbortController().signal
    const staged = await service.preparePlugin(mod, 4, signal)
    const collect = () => service.collect(demoContextHook, { target: 'test' })
    expect(await collect()).toEqual([])
    expect(service.getProviders(fixtureDemoProviderToken)).toEqual([])
    expect(service.getProvider(fixtureDemoProviderToken, 'sample', id)).toBeUndefined()
    expect(service.getProvider(fixtureDemoProviderToken, 'sample')).toBeUndefined()
    await expect(context.storage.kv.set('draft', true)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    context.events.emit('status', {})
    expect(broadcastSpy).not.toHaveBeenCalled()
    staged.publish(new Map())
    expect(await collect()).toMatchObject([{ content: 'ok' }])
    expect(service.getProviders(fixtureDemoProviderToken)).toMatchObject([{ id: 'sample' }])
    expect(service.getRuntime(id)).toMatchObject({ runtimeState: 'active', generation: 4 })
    const retired = context
    await staged.dispose()
    const next = await service.preparePlugin(mod, 5, signal)
    next.publish(new Map())
    await staged.dispose()
    expect(() => staged.publish(new Map())).toThrow('Stale')
    await expect(retired.storage.kv.set('draft', true)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    expect(await collect()).toHaveLength(1)
    await next.dispose()
    expect(await collect()).toEqual([])
  })

  it('keeps compensation handles usable while withdrawing official providers and blocking new calls', async () => {
    const id = 'cherry.rollback'
    let ctx!: ServerPluginContext
    const prepared = await service.preparePlugin(
      defineServerPlugin({
        id,
        setup(context) {
          ctx = context
          context.registerProvider(fixtureDemoProviderToken, { id: 'sample', label: 'Rollback' })
        }
      }),
      1,
      new AbortController().signal
    )
    prepared.publish(new Map())
    const operation = service.runPluginOperation(id, async ({ signal }) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      return ctx.system.shellEnv()
    })
    const drain = prepared.dispose()
    expect(service.getProviders(fixtureDemoProviderToken)).toHaveLength(0)
    await expect(service.runPluginOperation(id, async () => {})).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    await expect(operation).resolves.toBeTypeOf('object')
    await drain
    await expect(ctx.system.shellEnv()).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  })

  it('retains only failed official cleanups for retry and reserves the ID until they succeed', async () => {
    const id = 'cherry.cleanup'
    const done = vi.fn()
    const busy = vi.fn(async () => {}).mockRejectedValueOnce(new Error('busy'))
    const mod = defineServerPlugin({
      id,
      setup(ctx) {
        ctx.onDispose(done)
        return busy
      }
    })
    const signal = new AbortController().signal
    const prepared = await service.preparePlugin(mod, 1, signal)
    prepared.publish(new Map())
    await expect(prepared.dispose()).rejects.toThrow()
    expect(done).toHaveBeenCalledOnce()
    await expect(service.preparePlugin(mod, 2, signal)).rejects.toMatchObject({ code: 'CONFLICT' })
    await prepared.dispose()
    expect(done).toHaveBeenCalledOnce()
    expect(busy).toHaveBeenCalledTimes(2)
    const next = await service.preparePlugin(defineServerPlugin({ id }), 2, signal)
    await next.dispose()
  })

  it('retries abandoned setup cleanup before allowing a replacement to start', async () => {
    const id = 'fixture.abandoned'
    const signal = new AbortController().signal
    const released = vi.fn()
    let busy = true
    const broken = defineServerPlugin({
      id,
      setup(ctx) {
        ctx.onDispose(() => {
          if (busy) throw new Error('busy')
          released()
        })
        throw new Error('setup failed')
      }
    })
    const setup = vi.fn()
    const replacement = defineServerPlugin({ id, setup })
    await expect(service.preparePlugin(broken, 1, signal)).rejects.toThrow()
    await expect(service.preparePlugin(replacement, 2, signal)).rejects.toThrow()
    expect(setup).not.toHaveBeenCalled()
    busy = false
    const next = await service.preparePlugin(replacement, 3, signal)
    expect(released).toHaveBeenCalledBefore(setup)
    await next.dispose()
  })

  it('still disposes later plugins when one official cleanup fails during shutdown', async () => {
    const first = defineServerPlugin({
      id: 'fixture.first',
      setup(ctx) {
        ctx.onDispose(async () => {
          throw new Error('busy')
        })
      }
    })
    const prepared = await service.preparePlugin(first, 1, new AbortController().signal)
    prepared.publish(new Map())
    const cleanup = vi.fn()
    await service.registerPlugin(defineServerPlugin({ id: 'fixture.second', setup: () => cleanup }))
    await service._doDestroy()
    expect(cleanup).toHaveBeenCalledOnce()
  })

  it('cancels pending setup through its disposal callback before awaiting setup completion', async () => {
    const controller = new AbortController()
    const gate = Promise.withResolvers<void>()
    const cleanup = vi.fn(() => gate.resolve())
    const pending = service
      .preparePlugin(
        defineServerPlugin({
          id: 'cherry.cancel',
          async setup(ctx) {
            ctx.onDispose(cleanup)
            await gate.promise
          }
        }),
        1,
        controller.signal
      )
      .catch((error) => error)
    controller.abort()
    await new Promise((resolve) => setImmediate(resolve))
    const cancelled = cleanup.mock.calls.length
    gate.resolve()
    expect(await pending).toBe(controller.signal.reason)
    expect(cancelled).toBe(1)
    expect(cleanup).toHaveBeenCalledOnce()
  })

  it('does not evict expired persisted cache during private preparation', async () => {
    const id = 'cherry.cache'
    const dir = application.getPath('feature.plugins.cache', id)
    const file = path.join(dir, PLUGIN_PERSIST_CACHE_FILE)
    fs.mkdirSync(dir, { recursive: true })
    const previous = JSON.stringify({
      'data.test': { value: 'old', expiresAt: 1 },
      'data.active': { value: 'current' }
    })
    fs.writeFileSync(file, previous)
    const prepared = await service.preparePlugin(
      defineServerPlugin({
        id,
        setup(ctx) {
          const data = ctx.cache.namespace('data', { persist: true })
          expect(data.get('test')).toBeUndefined()
          expect(data.get('active')).toBeUndefined()
          expect(data.set('active', 'staged')).toBe(false)
        }
      }),
      1,
      new AbortController().signal
    )
    await prepared.dispose()
    expect(fs.readFileSync(file, 'utf8')).toBe(previous)
  })

  it('releases the registration after setup failure or cancellation during preparation', async () => {
    const id = 'cherry.retry'
    const cleanup = vi.fn()
    const controller = new AbortController()
    const fail = defineServerPlugin({
      id,
      setup(ctx) {
        ctx.onDispose(cleanup)
        throw new Error('trial failed')
      }
    })
    await expect(service.preparePlugin(fail, 1, controller.signal)).rejects.toThrow('trial failed')
    const cancel = defineServerPlugin({
      id,
      setup(ctx) {
        ctx.onDispose(cleanup)
        controller.abort()
      }
    })
    await expect(service.preparePlugin(cancel, 2, controller.signal)).rejects.toThrow()
    expect(cleanup).toHaveBeenCalledTimes(2)
    expect((await service.registerPlugin(defineServerPlugin({ id }))).runtimeState).toBe('active')
  })

  it('allows a tap without a duplicate declaration and respects its error policy', async () => {
    const id = 'fixture.restricted'
    const fail = async () => {
      throw new Error('failed')
    }
    const setup = (ctx: ServerPluginContext) => {
      ctx.hooks.tap(demoContextHook, fail)
    }
    await expect(service.registerPlugin(defineServerPlugin({ id, execution: 'data', setup }))).rejects.toMatchObject({
      code: 'PERMISSION_DENIED'
    })
    await expect(service.registerPlugin({ id, execution: 'trusted-worker', setup })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED'
    })
    await expect(service.registerPlugin({ id, execution: 'data' }, { activate: false })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED'
    })
    expect((await service.registerPlugin(defineServerPlugin({ id, setup }))).runtimeState).toBe('active')
    await expect(service.collect(demoContextHook, { target: 'workspace' })).resolves.toEqual([])
    await service.registerPlugin(
      defineServerPlugin({
        id: 'fixture.strict',
        setup(ctx) {
          ctx.hooks.tap(demoContextHook, fail, { onError: 'deny' })
        }
      })
    )
    await expect(service.collect(demoContextHook, { target: 'workspace' })).rejects.toThrow('fixture.strict')
  })

  it.each([
    ['', 'pass'],
    ['  ', 'deny'],
    ['fixture.context', 'ignore']
  ])('rejects invalid hook registrations before publication (%s, %s)', async (key, mode) => {
    const mod = defineServerPlugin({
      id: 'cherry.invalid',
      setup(ctx) {
        ctx.hooks.tap(demoContextHook, async () => ({ id: 'test', content: 'hidden' }))
        ctx.hooks.tap(defineCollectorHook(key), async () => null, { onError: mode as 'pass' })
      }
    })
    await expect(service.preparePlugin(mod, 1, new AbortController().signal)).rejects.toThrow(/Invalid hook/)
    expect(await service.collect(demoContextHook, { target: 'test' })).toEqual([])
  })

  describe('model grants', () => {
    const generateImage = vi.fn()
    const read = vi.fn()
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const generateText = vi.fn()
    const preferences = MockMainPreferenceServiceUtils
    beforeEach(() => {
      preferences.resetMocks()
      preferences.setPreferenceValue('chat.default_model_id', 'demo::default')
      preferences.setPreferenceValue('feature.quick_assistant.model_id', 'demo::quick')
      preferences.setPreferenceValue('feature.paintings.default_model_id', null)
      MockApplicationUtils.setService('FileManager', {
        read: read.mockReset().mockResolvedValue({ mime: 'image/png', content: png })
      })
      MockApplicationUtils.setService('AiService', {
        generateImage: generateImage.mockReset().mockResolvedValue({
          files: [{ id: 'created', origin: 'internal', size: Buffer.byteLength(png, 'base64') }]
        }),
        generateText: generateText.mockReset().mockResolvedValue({ text: 'fix: handle edits' })
      })
    })
    afterEach(() => {
      MockApplicationUtils.clearService('AiService')
      MockApplicationUtils.clearService('FileManager')
      preferences.resetMocks()
    })

    const request = { model: 'quick', system: 'Give one subject', prompt: 'Updated src/file.ts' } as const

    async function prepare(grants: string[] = ['model.generate']) {
      let ctx!: ServerPluginContext
      const id = 'cherry.writer'
      const staged = await service.preparePlugin(
        defineServerPlugin({
          id,
          setup(context) {
            ctx = context
          }
        }),
        1,
        new AbortController().signal,
        undefined,
        undefined,
        officialAccess(id, grants)
      )
      return { ctx, staged }
    }

    it('selects default chat independently and never spends a text grant on images', async () => {
      const { ctx, staged } = await prepare()
      staged.publish(new Map())
      await ctx.model.generateText({ ...request, model: 'default' })
      expect(generateText.mock.lastCall?.[0].uniqueModelId).toBe('demo::default')
      await expect(ctx.model.generateImage({ prompt: 'A lake' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      expect(generateImage).not.toHaveBeenCalled()
      await staged.dispose()
    })

    it('returns only the generated bytes from the painting model and never falls back to chat', async () => {
      const { ctx, staged } = await prepare(['model.image.generate'])
      staged.publish(new Map())
      const image = { prompt: 'A lake' }
      await expect(ctx.model.generateText(request)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      await expect(ctx.model.generateImage(image)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
      expect(generateImage).not.toHaveBeenCalled()
      preferences.setPreferenceValue('feature.paintings.default_model_id', 'demo::painting')
      await expect(ctx.model.generateImage(image)).resolves.toEqual([{ mimeType: 'image/png', base64: png }])
      expect(generateImage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          uniqueModelId: 'demo::painting',
          mode: 'generate',
          prompt: 'A lake',
          cleanupPolicy: 'delete_when_unreferenced',
          requestOptions: expect.objectContaining({ maxRetries: 0 })
        })
      )
      expect(read).toHaveBeenCalledExactlyOnceWith('created', { encoding: 'base64' })
      expect(generateText).not.toHaveBeenCalled()
      await staged.dispose()
    })

    it('discards unsafe or oversized output and stops before reading files after revocation', async () => {
      const { ctx, staged } = await prepare(['model.image.generate'])
      staged.publish(new Map())
      preferences.setPreferenceValue('feature.paintings.default_model_id', 'demo::painting')
      const image = { prompt: 'A lake' }
      for (const file of [
        { origin: 'external', externalPath: 'private' },
        { origin: 'internal', size: 17 * 1024 * 1024 }
      ]) {
        generateImage.mockResolvedValueOnce({ files: [file] })
        await expect(ctx.model.generateImage(image)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
      }
      const pending = ctx.model.generateImage(image)
      await application
        .get('PreferenceService')
        .set('plugin.official.denied_access', { 'cherry.writer': ['model.image.generate'] })
      await expect(pending).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      expect(read).not.toHaveBeenCalled()
      await application.get('PreferenceService').set('plugin.official.denied_access', {})
      read.mockResolvedValueOnce({ content: png, mime: 'image/jpeg' })
      await expect(ctx.model.generateImage(image)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
      const truncated = png.slice(0, -24)
      generateImage.mockResolvedValueOnce({
        files: [{ id: 'partial', origin: 'internal', size: Buffer.byteLength(truncated, 'base64') }]
      })
      read.mockResolvedValueOnce({ content: truncated, mime: 'image/png' })
      await expect(ctx.model.generateImage(image)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
      read.mockResolvedValueOnce({ content: 'unsafe', mime: 'image/svg+xml' })
      await expect(ctx.model.generateImage(image)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
      await staged.dispose()
    })

    it('uses only the granted quick slot or its default fallback with a tool-free request', async () => {
      const { ctx, staged } = await prepare()
      await expect(ctx.model.generateText(request)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
      staged.publish(new Map())
      expect(generateText).not.toHaveBeenCalled()
      await expect(ctx.model.generateText(request)).resolves.toBe('fix: handle edits')
      expect(generateText).toHaveBeenCalledWith(
        expect.objectContaining({
          uniqueModelId: 'demo::quick',
          system: request.system,
          prompt: request.prompt,
          utilityTask: true,
          disableTools: true,
          reasoningEffort: 'none',
          requestOptions: expect.objectContaining({ maxRetries: 0 })
        })
      )
      preferences.setPreferenceValue('feature.quick_assistant.model_id', null)
      await ctx.model.generateText(request)
      expect(generateText.mock.lastCall?.[0].uniqueModelId).toBe('demo::default')
      preferences.setPreferenceValue('chat.default_model_id', null)
      await expect(ctx.model.generateText(request)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
      expect(generateText).toHaveBeenCalledTimes(2)
      await staged.dispose()
      await expect(ctx.model.generateText(request)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    })

    it('cancels the provider request on deactivation and rejects a late reply', async () => {
      const { ctx, staged } = await prepare()
      staged.publish(new Map())
      const reply = Promise.withResolvers<{ text: string }>()
      generateText.mockReturnValueOnce(reply.promise)
      const pending = ctx.model.generateText(request)
      const signal = generateText.mock.lastCall?.[0].requestOptions.signal
      const stopping = staged.dispose()
      await vi.waitFor(() => expect(signal.aborted).toBe(true))
      reply.resolve({ text: 'late' })
      await expect(pending).rejects.toMatchObject({ code: 'UNAVAILABLE' })
      await stopping
    })

    it('aborts an in-flight request permanently when the user turns access off and back on', async () => {
      const { ctx, staged } = await prepare()
      staged.publish(new Map())
      const reply = Promise.withResolvers<{ text: string }>()
      generateText.mockReturnValueOnce(reply.promise)
      const pending = ctx.model.generateText(request)
      const signal = generateText.mock.lastCall?.[0].requestOptions.signal
      const prefs = application.get('PreferenceService')
      await prefs.set('plugin.official.denied_access', { 'cherry.writer': ['model.generate'] })
      await prefs.set('plugin.official.denied_access', {})
      reply.resolve({ text: 'stale' })
      await expect(pending).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      expect(signal.aborted).toBe(true)
      await expect(ctx.model.generateText(request)).resolves.toBe('fix: handle edits')
      await staged.dispose()
    })

    it('rejects undeclared model access before contacting a provider', async () => {
      const { ctx, staged } = await prepare([])
      staged.publish(new Map())
      await expect(ctx.model.generateText(request)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      expect(generateText).not.toHaveBeenCalled()
      await staged.dispose()
    })

    it('limits input, redacts failures and suppresses late replies after cancellation or revocation', async () => {
      const { ctx, staged } = await prepare()
      staged.publish(new Map())
      await expect(ctx.model.generateText({ ...request, prompt: 'a'.repeat(100_000) })).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT'
      })
      await expect(ctx.model.generateText({ ...request, model: 'demo::other' as 'quick' })).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT'
      })
      expect(generateText).not.toHaveBeenCalled()
      generateText.mockRejectedValueOnce(new Error('sensitive upstream diagnostic'))
      await expect(ctx.model.generateText(request)).rejects.toMatchObject({
        code: 'UNAVAILABLE',
        message: expect.not.stringContaining('sensitive')
      })
      const slow = Promise.withResolvers<{ text: string }>()
      generateText.mockReturnValueOnce(slow.promise)
      const controller = new AbortController()
      const pending = ctx.model.generateText({ ...request, signal: controller.signal })
      const signal = generateText.mock.lastCall?.[0].requestOptions.signal
      await expect(ctx.model.generateText(request)).rejects.toMatchObject({ code: 'RATE_LIMITED' })
      controller.abort()
      expect(signal.aborted).toBe(true)
      slow.resolve({ text: 'late' })
      await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
      const final = ctx.model.generateText(request)
      preferences.setPreferenceValue('plugin.official.denied_access', { 'cherry.writer': ['model.generate'] })
      await expect(final).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      await expect(ctx.model.generateText(request)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      expect(generateText).toHaveBeenCalledTimes(3)
      await staged.dispose()
    })
  })

  it('discards a protected hook result if its grant is revoked while the handler runs', async () => {
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const handler = vi.fn(async () => {
      entered.resolve()
      await gate.promise
      return { id: 'test', content: 'private' }
    })
    let allowed = true
    const staged = await service.preparePlugin(
      defineServerPlugin({
        id: 'cherry.review',
        setup(ctx) {
          ctx.hooks.tap(demoContextHook, handler)
        }
      }),
      1,
      new AbortController().signal,
      undefined,
      undefined,
      { allows: () => allowed, hook: () => (allowed ? 'allowed' : 'denied') }
    )
    staged.publish(new Map())
    const pending = service.collect(demoContextHook, { target: 'workspace' })
    await entered.promise
    allowed = false
    gate.resolve()
    await expect(pending).resolves.toEqual([])
    expect(await service.collect(demoContextHook, { target: 'workspace' })).toEqual([])
    expect(handler).toHaveBeenCalledOnce()
    allowed = true
    await staged.dispose()
    expect(await service.collect(demoContextHook, { target: 'workspace' })).toEqual([])
    expect(handler).toHaveBeenCalledOnce()
  })

  it('activates, routes oRPC + hooks + providers, disables with generation fencing, preserves persist cache on disable, and clears cache explicitly', async () => {
    let capturedCtx!: ServerPluginContext
    let abortedInFlight = false
    let resolveEntered!: () => void
    const enteredInFlight = new Promise<void>((resolve) => {
      resolveEntered = resolve
    })
    const onDisposeSpy = vi.fn()

    const plugin = defineServerPlugin({
      id: 'fixture.alpha',
      version: '1.0.0',
      setup(ctx) {
        capturedCtx = ctx
        const osContract = implement(pingContract).$context<CallContext>()
        ctx.registerRpcRouter(
          osContract.router({
            ping: osContract.ping.handler(async ({ input }) => ({ reply: `pong:${input.value}` })),
            waitForever: osContract.waitForever.handler(async ({ context }) => {
              resolveEntered()
              await new Promise<void>((_, reject) => {
                context.signal.addEventListener(
                  'abort',
                  () => {
                    abortedInFlight = true
                    reject(new Error('aborted'))
                  },
                  { once: true }
                )
              })
            })
          })
        )
        ctx.hooks.tap(demoContextHook, async (input) => ({
          id: 'alpha.summary',
          content: `target:${input.target}`
        }))
        ctx.registerProvider(fixtureDemoProviderToken, { id: 'fixture.alpha', label: 'Alpha Provider' })
        ctx.onDispose(onDisposeSpy)
      }
    })

    const summary = await service.registerPlugin(plugin)
    expect(capturedCtx.paths.userAssets).toBe(application.getPath('feature.plugins.user_assets', plugin.id))
    expect(capturedCtx.paths).not.toHaveProperty('home')
    expect(summary).toMatchObject({
      runtimeState: 'active',
      generation: 1
    })

    expect(await service.invokeRpc({ pluginId: 'fixture.alpha', path: ['ping'], input: { value: 'hi' } })).toEqual({
      ok: true,
      data: { reply: 'pong:hi' }
    })
    expect(service.getProvider(fixtureDemoProviderToken, 'fixture.alpha')?.label).toBe('Alpha Provider')

    // Sibling plugin queries providers weakly through host token lookup and degrades to [] when disabled.
    const consumer = defineServerPlugin({
      id: 'fixture.beta',
      setup(ctx) {
        const osConsumer = implement({
          listLabels: oc.input(z.void()).output(z.array(z.string()))
        }).$context<CallContext>()
        ctx.registerRpcRouter(
          osConsumer.router({
            listLabels: osConsumer.listLabels.handler(async () =>
              ctx.getProviders(fixtureDemoProviderToken).map((provider) => provider.label)
            )
          })
        )
      }
    })
    await service.registerPlugin(consumer)
    expect(await service.invokeRpc({ pluginId: 'fixture.beta', path: ['listLabels'], input: undefined })).toEqual({
      ok: true,
      data: ['Alpha Provider']
    })
    const contexts = await service.collect(demoContextHook, { target: '/workspace' })
    expect(contexts).toEqual([{ id: 'alpha.summary', content: 'target:/workspace' }])

    const entries = capturedCtx.cache.namespace('data', { persist: true })
    expect(entries.set('entry:1', { value: 'saved' })).toBe(true)
    expect(entries.get('entry:1')).toEqual({ value: 'saved' })
    expect(fs.existsSync(path.join(capturedCtx.paths.cache, 'persist-cache.json'))).toBe(true)

    const inFlight = service.invokeRpc({
      pluginId: 'fixture.alpha',
      path: ['waitForever'],
      input: undefined,
      callId: 'c1'
    })
    await enteredInFlight
    const disabled = await service.deactivatePlugin('fixture.alpha')
    expect(disabled.runtimeState).toBe('disposed')
    expect(disabled.generation).toBe(2)
    expect(onDisposeSpy).toHaveBeenCalledTimes(1)
    expect(abortedInFlight).toBe(true)

    const inFlightResult = await inFlight
    expect(inFlightResult.ok).toBe(false)
    if (!inFlightResult.ok) expect(inFlightResult.error.code).toBe(PluginErrorCode.CANCELLED)

    const rejected = await service.invokeRpc({ pluginId: 'fixture.alpha', path: ['ping'], input: { value: 'after' } })
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) expect(rejected.error.code).toBe(PluginErrorCode.UNAVAILABLE)
    expect(service.getProvider(fixtureDemoProviderToken, 'fixture.alpha')).toBeUndefined()
    expect(await service.invokeRpc({ pluginId: 'fixture.beta', path: ['listLabels'], input: undefined })).toEqual({
      ok: true,
      data: []
    })

    // Stale generation handle cannot write cache or emit zombie events after disable.
    broadcastSpy.mockClear()

    expect(entries.set('zombie', true)).toBe(false)
    capturedCtx.events.emit('status', { dirty: true }, { resourceId: 'r1' })
    expect(broadcastSpy).not.toHaveBeenCalled()
    expect(entries.get('zombie')).toBeUndefined()
    expect(entries.get('entry:1')).toBeUndefined()

    const epochBeforeClear = service.getPluginCacheEpoch('fixture.alpha')
    service.clearPluginCache('fixture.alpha')
    expect(entries.get('entry:1')).toBeUndefined()
    expect(fs.existsSync(capturedCtx.paths.cache)).toBe(false)
    expect(service.getPluginCacheEpoch('fixture.alpha')).toBe(epochBeforeClear + 1)
    expect(broadcastSpy).toHaveBeenCalledWith(
      'plugin.storage_cleared',
      expect.objectContaining({
        pluginId: 'fixture.alpha',
        scope: 'cache',
        cacheEpoch: epochBeforeClear + 1,
        bootId: expect.any(String)
      })
    )
  })

  it('validates schema-backed events once on emit, respects options.scope fallback, and wires ctx.cache', async () => {
    let schemaCalls = 0
    const schema: StandardSchemaV1<{ number: number; state: string }, { number: number; state: string }> = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate(value: unknown) {
          schemaCalls += 1
          if (typeof value !== 'object' || value === null) return { issues: [{ message: 'expected object' }] }
          const rec = value as Record<string, unknown>
          if (typeof rec.number !== 'number' || typeof rec.state !== 'string') {
            return { issues: [{ message: 'invalid payload' }] }
          }
          return { value: { number: rec.number, state: rec.state } }
        }
      }
    }
    const events = defineEvents('fixture.schema-events', {
      'item.updated': { visibility: 'public', schema }
    } as const)
    let ctx!: ServerPluginContext
    await service.registerPlugin(
      defineServerPlugin({
        id: 'fixture.schema-events',
        setup(serverCtx) {
          ctx = serverCtx
        }
      })
    )

    // Direct emit with options.scope fallback validates exactly once.
    ctx.events.emit(events.tokens['item.updated'], { number: 7, state: 'OPEN' }, undefined, {
      scope: { sessionId: 's-direct' },
      source: 'webhook',
      version: 3
    })
    expect(schemaCalls).toBe(1)
    expect(broadcastSpy.mock.calls.at(-1)?.[1]).toMatchObject({
      pluginId: 'fixture.schema-events',
      event: 'item.updated',
      visibility: 'public',
      payload: { number: 7, state: 'OPEN' },
      scope: { sessionId: 's-direct' },
      source: 'webhook',
      version: 3
    })

    // Helper events.emit also validates exactly once (no double validation).
    schemaCalls = 0
    events.emit(ctx.events, 'item.updated', { number: 8, state: 'CLOSED' }, { scope: { sessionId: 's-helper' } })
    expect(schemaCalls).toBe(1)

    const ns = ctx.cache.namespace<string>('demo')
    expect(ns.set('k', 'v1')).toBe(true)
    expect(ctx.cache.namespace('demo').get('k')).toBe('v1')
    service.clearPluginCache('fixture.schema-events')
    expect(ns.get('k')).toBeUndefined()
  })

  it('isolates cold activations, clears only live readers and fences a late snapshot and query completion', async () => {
    const activated: ServerPluginContext[] = []
    for (const id of ['fixture.one', 'fixture.two']) {
      await service.registerPlugin(
        defineServerPlugin({
          id,
          setup(ctx) {
            activated.push(ctx)
          }
        })
      )
    }
    const [first, other] = activated
    const ns = first.cache.namespace('demo', { persist: true })
    const key = ['details', 42]
    const slow = Promise.withResolvers<string>()
    const load = vi.fn().mockReturnValueOnce(slow.promise).mockResolvedValue('new')
    const options = { queryKey: key, queryFn: load }
    const observed: string[] = []
    const observer = new QueryObserver<string>(first.query, options)
    const stop = observer.subscribe((result) => {
      if (result.isSuccess) observed.push(result.data)
    })
    expect(await other.query.query({ queryKey: key, queryFn: async () => 'separate' })).toBe('separate')
    service.clearPluginCache(first.pluginId)
    expect(ns.set('k', 'late')).toBe(false)
    expect(first.cache.namespace('demo', { persist: true }).set('k', 'saved')).toBe(true)
    slow.resolve('old')
    await vi.waitFor(() => expect(observed).toEqual(['new']))
    expect(load).toHaveBeenCalledTimes(2)
    expect(other.query.getQueryData(key)).toBe('separate')
    await service.deactivatePlugin(first.pluginId)
    expect(first.query.getQueryData(key)).toBeUndefined()
    expect(observer.hasListeners()).toBe(false)
    stop()
    await service.activatePlugin(first.pluginId)
    expect(activated[2].query.getQueryData(key)).toBeUndefined()
    expect(activated[2].cache.namespace('demo', { persist: true }).get('k')).toBe('saved')
  })

  it.each([true, false])(
    'releases subscriptions and pending loads when staging ends (failed setup %s)',
    async (fail) => {
      const result = Promise.withResolvers<string>()
      const observed = vi.fn()
      let signal!: AbortSignal
      let reader!: QueryObserver<string>
      const prepared = service.preparePlugin(
        defineServerPlugin({
          id: 'fixture.staged',
          setup(ctx) {
            reader = new QueryObserver<string>(ctx.query, {
              queryKey: ['setup'],
              queryFn: (request) => {
                signal = request.signal
                return result.promise
              }
            })
            reader.subscribe(observed)
            if (fail) throw new Error('setup failed')
          }
        }),
        1,
        new AbortController().signal
      )
      if (fail) await expect(prepared).rejects.toThrow()
      else await (await prepared).dispose()
      expect(signal.aborted).toBe(true)
      expect(reader.hasListeners()).toBe(false)
      observed.mockClear()
      result.resolve('stale')
      await result.promise
      expect(observed).not.toHaveBeenCalled()
    }
  )

  it('enforces defineEvent token ownership on events.emit', async () => {
    const ownEvent = defineEvent<{ count: number }>('fixture.owner', 'updated')
    const publicEvent = defineEvent<{ count: number }>('fixture.owner', 'announced', { visibility: 'public' })
    const foreignEvent = defineEvent<{ count: number }>('fixture.foreign', 'updated')
    let ownerCtx!: ServerPluginContext

    await service.registerPlugin(
      defineServerPlugin({
        id: 'fixture.owner',
        setup(ctx) {
          ownerCtx = ctx
        }
      })
    )

    ownerCtx.events.emit(ownEvent, { count: 1 }, { resourceId: 'r1' })
    expect(broadcastSpy).toHaveBeenCalledWith('plugin.event', {
      pluginId: 'fixture.owner',
      event: 'updated',
      visibility: 'private',
      payload: { count: 1 },
      scope: { resourceId: 'r1' }
    })

    ownerCtx.events.emit(publicEvent, { count: 4 })
    expect(broadcastSpy).toHaveBeenCalledWith('plugin.event', {
      pluginId: 'fixture.owner',
      event: 'announced',
      visibility: 'public',
      payload: { count: 4 }
    })

    broadcastSpy.mockClear()
    const forgedToken = { pluginId: 'fixture.owner', event: 'updated', visibility: 'private' }
    expect(() => ownerCtx.events.emit(forgedToken as typeof ownEvent, { count: 2 })).toThrow(PluginError)
    try {
      ownerCtx.events.emit(foreignEvent, { count: 3 })
      expect.unreachable('expected PERMISSION_DENIED for foreign defineEvent token')
    } catch (error) {
      expect(error).toMatchObject({ code: PluginErrorCode.PERMISSION_DENIED, outcome: 'not-dispatched' })
    }
    expect(broadcastSpy).not.toHaveBeenCalled()
  })

  describe('RPC ownership', () => {
    const pluginId = 'fixture.rpc'
    const request = { pluginId, path: ['ping'], callId: 'same-id', input: { value: 'write' } }
    const first = { senderId: 'first' }
    const second = { senderId: 'second' }
    const cancelled = { ok: false, error: { code: PluginErrorCode.CANCELLED, outcome: 'unknown' } }

    async function setupCalls() {
      const destroyed = new Emitter<{ id: string }>()
      const pooled = new Emitter<{ id: string }>()
      const baseGet = vi.mocked(application.get).getMockImplementation()!
      vi.spyOn(application, 'get').mockImplementation((name) => {
        if (name === 'PluginRegistryService') return service
        if (name === 'WindowManager')
          return {
            getWindow: () => ({ isDestroyed: () => false }),
            onWindowDestroyed: destroyed.event,
            onWindowRendererReset: new Emitter<{ id: string }>().event,
            onWindowReleasedToPool: pooled.event
          } as never
        return baseGet(name)
      })
      const entries = [Promise.withResolvers<AbortSignal>(), Promise.withResolvers<AbortSignal>()]
      const releases = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
      let calls = 0
      await service.registerPlugin(
        defineServerPlugin({
          id: pluginId,
          setup(ctx) {
            const contract = implement({ ping: pingContract.ping }).$context<CallContext>()
            ctx.registerRpcRouter(
              contract.router({
                ping: contract.ping.handler(async ({ context }) => {
                  const index = calls++
                  entries[index].resolve(context.signal)
                  await releases[index].promise
                  return { reply: 'done' }
                })
              })
            )
          }
        })
      )
      return { destroyed, pooled, entries, releases, calls: () => calls }
    }

    it('keeps a replacement router when an earlier registration of the same router is released', async () => {
      await service.registerPlugin(
        defineServerPlugin({
          id: pluginId,
          setup(ctx) {
            const contract = implement({ ping: pingContract.ping }).$context<CallContext>()
            const router = contract.router({ ping: contract.ping.handler(async () => ({ reply: 'active' })) })
            const old = ctx.registerRpcRouter(router)
            ctx.registerRpcRouter(router)
            old.dispose()
          }
        })
      )
      await expect(service.invokeRpc(request)).resolves.toEqual({ ok: true, data: { reply: 'active' } })
    })

    it('does not dispatch a call whose window was already released', async () => {
      const fixture = await setupCalls()
      fixture.releases[0].resolve()
      const result = await service.invokeRpc(request, { ...first, signal: AbortSignal.abort() })
      expect(result).toMatchObject({ ok: false, error: { code: PluginErrorCode.CANCELLED, outcome: 'not-dispatched' } })
      expect(fixture.calls()).toBe(0)
    })

    it.each(['cancel', 'destroyed', 'pooled'] as const)(
      'limits %s to the window that owns the call',
      async (action) => {
        const fixture = await setupCalls()
        const a = pluginHandlers['plugin.rpc.call'](request, first)
        const signalA = await fixture.entries[0].promise
        const b = pluginHandlers['plugin.rpc.call'](request, second)
        const signalB = await fixture.entries[1].promise
        if (action === 'cancel') await pluginHandlers['plugin.rpc.cancel']({ callId: request.callId }, first)
        else fixture[action].fire({ id: first.senderId })
        fixture.releases.forEach((r) => r.resolve())
        expect([signalA.aborted, signalB.aborted]).toEqual([true, false])
        await expect(a).resolves.toMatchObject(cancelled)
        await expect(b).resolves.toEqual({ ok: true, data: { reply: 'done' } })
        expect(fixture.destroyed.listenerCount).toBe(0)
        expect(fixture.pooled.listenerCount).toBe(0)
      }
    )

    it('rejects duplicate live requests from a sender before dispatch', async () => {
      const fixture = await setupCalls()
      const pending = pluginHandlers['plugin.rpc.call'](request, first)
      await fixture.entries[0].promise
      const duplicate = pluginHandlers['plugin.rpc.call'](request, first)
      fixture.releases.forEach((r) => r.resolve())
      await expect(duplicate).resolves.toMatchObject({
        ok: false,
        error: { code: PluginErrorCode.CONFLICT, outcome: 'not-dispatched' }
      })
      await expect(pending).resolves.toMatchObject({ ok: true })
      expect(fixture.calls()).toBe(1)
    })

    it('fences late success after reactivation without replaying writes or deleting the replacement call', async () => {
      const fixture = await setupCalls()
      const stale = pluginHandlers['plugin.rpc.call'](request, first)
      await fixture.entries[0].promise
      await service.deactivatePlugin(pluginId)
      await service.activatePlugin(pluginId)
      const current = pluginHandlers['plugin.rpc.call'](request, first)
      const signal = await fixture.entries[1].promise
      fixture.releases[0].resolve()
      await expect(stale).resolves.toMatchObject(cancelled)
      await expect(pluginHandlers['plugin.rpc.cancel']({ callId: request.callId }, first)).resolves.toEqual({
        cancelled: true
      })
      fixture.releases[1].resolve()
      expect(signal.aborted).toBe(true)
      await expect(current).resolves.toMatchObject(cancelled)
      expect(fixture.calls()).toBe(2)
    })
  })

  it('keeps existing worktrees and repositories separate from ordinary plugin assets', async () => {
    const paths = new Map<string, ServerPluginContext['paths']>()
    const capture = (id: string) =>
      defineServerPlugin({
        id,
        setup(ctx) {
          paths.set(id, ctx.paths)
        }
      })
    for (const id of ['cherry.git', 'cherry.github', 'cherry.other']) {
      const prepared = await service.preparePlugin(capture(id), 1, new AbortController().signal)
      await prepared.dispose()
    }
    expect(paths.get('cherry.git')).toMatchObject({
      userAssets: application.getPath('feature.plugins.user_assets.worktrees'),
      repositories: application.getPath('feature.plugins.user_assets.repos'),
      legacyWorktrees: application.getPath('feature.plugins.legacy_worktrees'),
      data: application.getPath('feature.plugins.data', 'cherry.git')
    })
    expect(paths.get('cherry.github')?.userAssets).toBe(paths.get('cherry.git')?.repositories)
    expect(paths.get('cherry.other')?.userAssets).toBe(
      application.getPath('feature.plugins.user_assets', 'cherry.other')
    )
    expect(paths.get('cherry.other')).not.toHaveProperty('repositories')
    expect(paths.get('cherry.other')).not.toHaveProperty('legacyWorktrees')
  })

  it('separates cache, private data, and userAssets directories during clearPluginCache and clearPluginData', async () => {
    let ctxA!: ServerPluginContext
    let ctxB!: ServerPluginContext
    await service.registerPlugin(
      defineServerPlugin({
        id: 'fixture.paths.a',
        setup(ctx) {
          ctxA = ctx
        }
      })
    )
    await service.registerPlugin(
      defineServerPlugin({
        id: 'fixture.paths.b',
        setup(ctx) {
          ctxB = ctx
        }
      })
    )

    for (const dir of [ctxA.paths.cache, ctxA.paths.data, ctxA.paths.userAssets, ctxB.paths.cache, ctxB.paths.data]) {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'marker.txt'), 'ok')
    }

    // Clear cache removes only plugin A's cache dir, keeping data, userAssets, and plugin B intact.
    service.clearPluginCache('fixture.paths.a')
    expect(fs.existsSync(ctxA.paths.cache)).toBe(false)
    expect(fs.existsSync(path.join(ctxA.paths.data, 'marker.txt'))).toBe(true)
    expect(fs.existsSync(path.join(ctxA.paths.userAssets, 'marker.txt'))).toBe(true)
    expect(fs.existsSync(path.join(ctxB.paths.cache, 'marker.txt'))).toBe(true)

    // Re-create cache file, then Clear Data removes cache + data but preserves userAssets and plugin B.
    fs.mkdirSync(ctxA.paths.cache, { recursive: true })
    fs.writeFileSync(path.join(ctxA.paths.cache, 'marker.txt'), 'ok')
    broadcastSpy.mockClear()

    await service.clearPluginData('fixture.paths.a')
    expect(fs.existsSync(ctxA.paths.cache)).toBe(false)
    expect(fs.existsSync(ctxA.paths.data)).toBe(false)
    expect(fs.existsSync(path.join(ctxA.paths.userAssets, 'marker.txt'))).toBe(true)
    expect(fs.existsSync(path.join(ctxB.paths.data, 'marker.txt'))).toBe(true)
    expect(broadcastSpy).toHaveBeenCalledWith(
      'plugin.storage_cleared',
      expect.objectContaining({
        pluginId: 'fixture.paths.a',
        scope: 'data',
        generation: 1,
        cacheEpoch: expect.any(Number),
        bootId: expect.any(String)
      })
    )
  })

  it('rolls back partial registrations and transitions to faulted if setup throws', async () => {
    const broken = defineServerPlugin({
      id: 'fixture.broken',
      setup(ctx) {
        ctx.hooks.tap(demoContextHook, async () => ({ id: 'leak', content: 'should-not-remain' }))
        throw new Error('init crashed')
      }
    })

    const summary = await service.registerPlugin(broken)
    expect(summary.runtimeState).toBe('faulted')
    expect(summary.lastError).toBe('init crashed')

    const collected = await service.collect(demoContextHook, { target: '/workspace' })
    expect(collected).toEqual([])
  })

  it('rejects malformed plugin IDs and supports UI-only canonical Main descriptors without setup', async () => {
    await expect(service.registerPlugin(defineServerPlugin({ id: 'bad:plugin..id' }))).rejects.toMatchObject({
      code: PluginErrorCode.INVALID_ARGUMENT
    })

    const uiOnlySummary = await service.registerPlugin(defineServerPlugin({ id: 'fixture.ui-only', version: '1.2.3' }))
    expect(uiOnlySummary).toMatchObject({
      runtimeState: 'active',
      generation: 1
    })

    const disabled = await service.deactivatePlugin('fixture.ui-only')
    expect(disabled).toMatchObject({
      runtimeState: 'disposed'
    })

    const enabled = await service.activatePlugin('fixture.ui-only')
    expect(enabled).toMatchObject({
      runtimeState: 'active'
    })

    const epochBeforeClear = service.getPluginCacheEpoch('fixture.ui-only')
    service.clearPluginCache('fixture.ui-only')
    expect(broadcastSpy).toHaveBeenCalledWith(
      'plugin.storage_cleared',
      expect.objectContaining({
        pluginId: 'fixture.ui-only',
        scope: 'cache',
        cacheEpoch: epochBeforeClear + 1,
        bootId: expect.any(String)
      })
    )
  })

  it('isolates deferred setup completion after disable and re-enable without touching replacement generation resources', async () => {
    let releaseSetup1!: () => void
    const setupGate1 = new Promise<void>((resolve) => {
      releaseSetup1 = resolve
    })
    const lateOnDispose1 = vi.fn()
    const returnedTeardown1 = vi.fn()
    const onDispose3 = vi.fn()
    let activationSeq = 0

    const racePlugin = defineServerPlugin({
      id: 'fixture.deferred',
      async setup(ctx) {
        const seq = ++activationSeq
        if (seq === 1) {
          await setupGate1
          ctx.hooks.tap(demoContextHook, async () => ({ id: 'stale', content: 'from-gen-1' }))
          ctx.registerProvider(fixtureDemoProviderToken, { id: 'fixture.deferred', label: 'Gen 1 Provider' })
          ctx.registerRpcRouter(
            implement({ status: oc.input(z.void()).output(z.object({ gen: z.number() })) })
              .$context<CallContext>()
              .router({
                status: implement({ status: oc.input(z.void()).output(z.object({ gen: z.number() })) })
                  .$context<CallContext>()
                  .status.handler(async () => ({ gen: 1 }))
              })
          )
          ctx.onDispose(lateOnDispose1)
          return returnedTeardown1
        }
        const osContract = implement({
          status: oc.input(z.void()).output(z.object({ gen: z.number() }))
        }).$context<CallContext>()
        ctx.registerRpcRouter(
          osContract.router({
            status: osContract.status.handler(async () => ({ gen: 3 }))
          })
        )
        ctx.onDispose(onDispose3)
        return undefined
      }
    })

    const registerPromise = service.registerPlugin(racePlugin)
    await Promise.resolve()

    const disabled = await service.deactivatePlugin('fixture.deferred')
    expect(disabled.generation).toBe(2)
    expect(disabled.runtimeState).toBe('disposed')

    const enabled = await service.activatePlugin('fixture.deferred')
    expect(enabled.generation).toBe(3)
    expect(enabled.runtimeState).toBe('active')

    releaseSetup1()
    await registerPromise

    expect(lateOnDispose1).toHaveBeenCalledTimes(1)
    expect(returnedTeardown1).toHaveBeenCalledTimes(1)
    expect(onDispose3).not.toHaveBeenCalled()
    expect(service.getProvider(fixtureDemoProviderToken, 'fixture.deferred')).toBeUndefined()
    expect(await service.collect(demoContextHook, { target: '/workspace' })).toEqual([])
    expect(await service.invokeRpc({ pluginId: 'fixture.deferred', path: ['status'], input: undefined })).toEqual({
      ok: true,
      data: { gen: 3 }
    })

    const afterGen3 = service.getRuntime('fixture.deferred')
    expect(afterGen3).toMatchObject({ generation: 3, runtimeState: 'active' })
  })

  it('ignores stale setup rejection after disable and re-enable so replacement generation stays active', async () => {
    let rejectSetup1!: (err: Error) => void
    const setupGate1 = new Promise<void>((_, reject) => {
      rejectSetup1 = reject
    })
    let activationSeq = 0

    const raceRejectPlugin = defineServerPlugin({
      id: 'fixture.deferred.reject',
      async setup(ctx) {
        const seq = ++activationSeq
        if (seq === 1) {
          await setupGate1
          return
        }
        const osContract = implement({ ping: oc.input(z.void()).output(z.string()) }).$context<CallContext>()
        ctx.registerRpcRouter(osContract.router({ ping: osContract.ping.handler(async () => 'alive-gen-3') }))
      }
    })

    const registerPromise = service.registerPlugin(raceRejectPlugin)
    await Promise.resolve()

    await service.deactivatePlugin('fixture.deferred.reject')
    const enabled = await service.activatePlugin('fixture.deferred.reject')
    expect(enabled).toMatchObject({ generation: 3, runtimeState: 'active' })

    rejectSetup1(new Error('stale gen-1 boom'))
    await registerPromise

    const current = service.getRuntime('fixture.deferred.reject')
    expect(current).toMatchObject({
      generation: 3,
      runtimeState: 'active'
    })
    expect(current?.lastError).toBeUndefined()
    expect(await service.invokeRpc({ pluginId: 'fixture.deferred.reject', path: ['ping'], input: undefined })).toEqual({
      ok: true,
      data: 'alive-gen-3'
    })
  })

  describe('ctx.storage, ctx.secrets, generation fence, and plugin.clear_data IPC', () => {
    setupTestDatabase()

    beforeEach(() => {
      const registerPlugin = service.registerPlugin.bind(service)
      vi.spyOn(service, 'registerPlugin').mockImplementation((mod, options) => {
        application
          .get('DbService')
          .getDb()
          .insert(pluginTable)
          .values({ id: mod.id, source: 'local', enabled: true })
          .onConflictDoNothing()
          .run()
        return registerPlugin(mod, options)
      })
    })

    function seedSessionRow(id: string): void {
      const db = application.get('DbService').getDb()
      db.insert(agentWorkspaceTable)
        .values({ id: 'ws-plugin-test', name: 'ws', path: '/tmp/ws-plugin-test', type: 'user', orderKey: 'a0' })
        .onConflictDoNothing()
        .run()
      db.insert(agentSessionTable)
        .values({ id, workspaceId: 'ws-plugin-test', name: id, orderKey: 'a0' })
        .onConflictDoNothing()
        .run()
    }

    it('keeps UI state across disable while disallowing plugin-authored command replacement consent', async () => {
      const pluginId = 'fixture.consent'
      let context!: ServerPluginContext
      await service.registerPlugin(
        defineServerPlugin({
          id: pluginId,
          setup(ctx) {
            context = ctx
          }
        })
      )
      const key = 'settings.allowCommandReplacement'
      await expect(context.storage.kv.set(key, true)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
      await expect(context.storage.batch([{ op: 'setKv', key, value: true }])).rejects.toMatchObject({
        code: 'PERMISSION_DENIED'
      })
      expect(service.getPluginSettings(pluginId)).toEqual({ generation: 0, values: {} })
    })

    it('isolates storage/secrets per plugin, fences stale handles on disable, separates clear_cache from clear_data, and exposes no secret read IPC', async () => {
      // IPC contract guard: clear_data exists and no secret read route is exposed to Renderer
      expect(Object.keys(pluginRequestSchemas)).toContain('plugin.clear_data')
      expect(Object.keys(pluginRequestSchemas).some((key) => key.includes('secret'))).toBe(false)

      const contextsA: ServerPluginContext[] = []
      let ctxB!: ServerPluginContext

      await service.registerPlugin(
        defineServerPlugin({
          id: 'fixture.persist.a',
          setup(ctx) {
            contextsA.push(ctx)
          }
        })
      )
      await service.registerPlugin(
        defineServerPlugin({
          id: 'fixture.persist.b',
          setup(ctx) {
            ctxB = ctx
          }
        })
      )

      seedSessionRow('sess-1')
      const firstCtxA = contextsA[0]
      await firstCtxA.storage.kv.set('cursor', { page: 1 })
      await firstCtxA.storage.entity.set('session', 'sess-1', 'binding', 'primary', { branch: 'feat/a' })
      await firstCtxA.secrets.set('api_token', 'tok-a')
      firstCtxA.cache.namespace('samples', { persist: true }).set('temp', 'cached-a')

      await ctxB.storage.kv.set('cursor', { page: 99 })
      await ctxB.secrets.set('api_token', 'tok-b')

      // Strict per-plugin isolation
      expect((await firstCtxA.storage.kv.get('cursor'))?.value).toEqual({ page: 1 })
      expect((await ctxB.storage.kv.get('cursor'))?.value).toEqual({ page: 99 })
      expect(await firstCtxA.secrets.get('api_token')).toBe('tok-a')
      expect(await ctxB.secrets.get('api_token')).toBe('tok-b')

      // clear_cache clears cache only, preserving SQLite storage & secrets
      const pluginId = 'fixture.persist.a'
      const { generation: cacheGeneration } = service.getPluginSettings(pluginId)
      const pendingSetting = { pluginId, key: 'mode', value: 'after cache clear', generation: cacheGeneration }
      service.clearPluginCache(pluginId)
      service.setPluginSetting(pluginId, pendingSetting.key, pendingSetting.value, pendingSetting.generation)
      expect(pluginStorageService.getKv(pluginId, 'settings.mode')?.value).toBe('after cache clear')
      expect(firstCtxA.cache.namespace('samples', { persist: true }).get('temp')).toBeUndefined()
      expect((await firstCtxA.storage.kv.get('cursor'))?.value).toEqual({ page: 1 })
      expect(await firstCtxA.secrets.get('api_token')).toBe('tok-a')

      // Disable preserves durable SQLite data & secrets while fencing stale handles immediately
      await service.deactivatePlugin('fixture.persist.a')
      await expect(firstCtxA.storage.kv.set('zombie', true)).rejects.toMatchObject({
        code: PluginErrorCode.UNAVAILABLE
      })
      await expect(firstCtxA.secrets.set('zombie', 'nope')).rejects.toMatchObject({
        code: PluginErrorCode.UNAVAILABLE
      })
      expect(pluginStorageService.getKv('fixture.persist.a', 'cursor')?.value).toEqual({ page: 1 })
      expect(pluginStorageService.getKv('fixture.persist.a', 'zombie')).toBeUndefined()
      expect(pluginStorageService.getSecret('fixture.persist.a', 'api_token')).toBe('tok-a')

      // Re-enable restores access with a fresh generation
      await service.activatePlugin('fixture.persist.a')
      const secondCtxA = contextsA[1]
      expect((await secondCtxA.storage.kv.get('cursor'))?.value).toEqual({ page: 1 })
      await expect(firstCtxA.storage.kv.get('cursor')).rejects.toBeInstanceOf(PluginError)

      // Wire plugin.clear_data IPC handler (default preserves secrets and restarts active plugin cleanly)
      const manager = managerFor('fixture.persist.a')
      const baseGet = vi.mocked(application.get).getMockImplementation()!
      vi.spyOn(application, 'get').mockImplementation((name) => {
        if (name === 'PluginManagerService') return manager
        return baseGet(name)
      })

      await pluginHandlers['plugin.clear_data']({ pluginId }, {} as never)
      await pluginHandlers['plugin.clear_cache']({ pluginId }, {} as never)
      await pluginHandlers['plugin.settings.set'](pendingSetting, {} as never)
      expect(pluginStorageService.getKv(pluginId, 'settings.mode')).toBeUndefined()

      // Pre-clear handle is fenced; reactivated handle sees empty KV/entity state but preserved secret
      await expect(secondCtxA.storage.kv.set('resurrect', true)).rejects.toMatchObject({
        code: PluginErrorCode.UNAVAILABLE
      })
      const thirdCtxA = contextsA[2]
      expect(await thirdCtxA.storage.kv.get('cursor')).toBeUndefined()
      expect(await thirdCtxA.storage.entity.get('session', 'sess-1', 'binding', 'primary')).toBeUndefined()
      expect(await thirdCtxA.secrets.get('api_token')).toBe('tok-a')
      // Plugin B untouched
      expect((await ctxB.storage.kv.get('cursor'))?.value).toEqual({ page: 99 })

      // Explicit includeSecrets: true purges secrets too
      await pluginHandlers['plugin.clear_data']({ pluginId: 'fixture.persist.a', includeSecrets: true }, {} as never)
      const fourthCtxA = contextsA[3]
      expect(await fourthCtxA.secrets.get('api_token')).toBeUndefined()
      expect(await fourthCtxA.secrets.has('api_token')).toBe(false)
      expect(await ctxB.secrets.get('api_token')).toBe('tok-b')

      // Settings KV IPC reads/writes both when enabled (visible to server plugin ctx.storage) and when disabled
      const { generation } = await pluginHandlers['plugin.settings.get']({ pluginId }, {} as never)
      await pluginHandlers['plugin.settings.set'](
        { pluginId, key: 'mode.default', value: 'strict', generation },
        {} as never
      )
      expect((await fourthCtxA.storage.kv.get('settings.mode.default'))?.value).toBe('strict')
      await service.deactivatePlugin('fixture.persist.a')
      await pluginHandlers['plugin.settings.set']({ pluginId, key: 'mode.flag', value: true, generation }, {} as never)
      expect(await pluginHandlers['plugin.settings.get']({ pluginId: 'fixture.persist.a' }, {} as never)).toEqual({
        generation,
        values: { 'mode.default': 'strict', 'mode.flag': true }
      })
    })

    it('keeps a registered plugin setting cleared in either IPC order', async () => {
      const pluginId = 'fixture.settings.clear'
      const otherPluginId = 'fixture.settings.other'
      for (const id of [pluginId, otherPluginId]) {
        await service.registerPlugin(defineServerPlugin({ id, setup() {} }))
      }
      const manager = managerFor(pluginId)
      const baseGet = vi.mocked(application.get).getMockImplementation()!
      vi.spyOn(application, 'get').mockImplementation((name) => {
        if (name === 'PluginRegistryService') return service
        if (name === 'PluginManagerService') return manager
        return baseGet(name)
      })
      const ctx = {} as never
      const { generation } = await pluginHandlers['plugin.settings.get']({ pluginId }, ctx)
      const other = await pluginHandlers['plugin.settings.get']({ pluginId: otherPluginId }, ctx)
      const edit = { pluginId, key: 'mode', value: 'old', generation }

      await pluginHandlers['plugin.settings.set'](edit, ctx)
      expect(pluginStorageService.getKv(pluginId, 'settings.mode')?.value).toBe('old')
      await pluginHandlers['plugin.clear_data']({ pluginId }, ctx)
      expect(pluginStorageService.getKv(pluginId, 'settings.mode')).toBeUndefined()
      await expect(pluginHandlers['plugin.settings.set'](edit, ctx)).resolves.toBeUndefined()
      expect(pluginStorageService.getKv(pluginId, 'settings.mode')).toBeUndefined()

      const fresh = await pluginHandlers['plugin.settings.get']({ pluginId }, ctx)
      expect(fresh).toEqual({ generation: generation + 1, values: {} })
      await expect(
        pluginHandlers['plugin.settings.set']({ ...edit, generation: fresh.generation + 1 }, ctx)
      ).resolves.toBeUndefined()
      expect(pluginStorageService.getKv(pluginId, 'settings.mode')).toBeUndefined()

      await pluginHandlers['plugin.settings.set']({ ...edit, value: 'fresh', generation: fresh.generation }, ctx)
      await pluginHandlers['plugin.settings.set'](
        { ...edit, pluginId: otherPluginId, generation: other.generation },
        ctx
      )
      expect(pluginStorageService.getKv(pluginId, 'settings.mode')?.value).toBe('fresh')
      expect(pluginStorageService.getKv(otherPluginId, 'settings.mode')?.value).toBe('old')

      const purge = vi.spyOn(pluginStorageService, 'purgeForPlugin').mockImplementationOnce(() => {
        throw new Error('SQLite purge failed')
      })
      try {
        await expect(pluginHandlers['plugin.clear_data']({ pluginId }, ctx)).rejects.toThrow('SQLite purge failed')
      } finally {
        purge.mockRestore()
      }
      expect(await pluginHandlers['plugin.settings.get']({ pluginId }, ctx)).toEqual({
        generation: fresh.generation,
        values: { mode: 'fresh' }
      })

      BaseService.resetInstances()
      const restarted = new PluginRegistryService()
      expect(restarted.getPluginSettings(pluginId)).toEqual({ generation: 0, values: { mode: 'fresh' } })

      await pluginHandlers['plugin.clear_data']({ pluginId }, ctx)
      await pluginHandlers['plugin.clear_data']({ pluginId }, ctx)
      expect(await pluginHandlers['plugin.settings.get']({ pluginId }, ctx)).toEqual({
        generation: fresh.generation + 2,
        values: {}
      })
    })

    it('preserves registered protected data paths while purging all plugin storage during clearPluginData', async () => {
      const pluginId = 'fixture.env.owner'
      let capturedCtx!: ServerPluginContext
      await service.registerPlugin(
        defineServerPlugin({
          id: pluginId,
          setup(ctx) {
            capturedCtx = ctx
          }
        })
      )

      const activeDir = path.join(capturedCtx.paths.data, 'envs', 'bucket-a', 'env-1')
      const scratchPath = path.join(capturedCtx.paths.data, 'scratch.json')
      const staleDir = path.join(capturedCtx.paths.data, 'envs', 'bucket-a', 'stale-env')
      fs.mkdirSync(activeDir, { recursive: true })
      fs.mkdirSync(staleDir, { recursive: true })
      fs.writeFileSync(path.join(activeDir, 'uncommitted.txt'), 'keep me')
      fs.writeFileSync(scratchPath, '{}')
      fs.writeFileSync(path.join(staleDir, 'old.txt'), 'remove me')

      seedSessionRow('sess-1')
      const guard = service.registerProtectedDataPathsProvider((id) => (id === pluginId ? [activeDir] : []))

      await capturedCtx.storage.entity.set('session', 'sess-1', 'binding', 'primary', { ok: true })
      await capturedCtx.storage.kv.set('temp', 'gone')

      await service.clearPluginData(pluginId)

      // Protected subtree survives while sibling scratch/stale entries and all plugin storage are purged
      expect(fs.readFileSync(path.join(activeDir, 'uncommitted.txt'), 'utf-8')).toBe('keep me')
      expect(fs.existsSync(scratchPath)).toBe(false)
      expect(fs.existsSync(staleDir)).toBe(false)
      expect(pluginStorageService.getKv(pluginId, 'temp')).toBeUndefined()
      expect(pluginStorageService.getEntity(pluginId, 'session', 'sess-1', 'binding', 'primary')).toBeUndefined()

      // Once the provider is disposed, the path is no longer protected on a subsequent clear
      guard.dispose()
      await service.clearPluginData(pluginId)
      expect(fs.existsSync(activeDir)).toBe(false)
    })

    it('broadcasts storage_cleared after SQLite purge even when directory removal fails, reports partial completion, and restores runtime', async () => {
      const pluginId = 'fixture.rm.fail'
      let capturedCtx!: ServerPluginContext
      await service.registerPlugin(
        defineServerPlugin({
          id: pluginId,
          setup(ctx) {
            capturedCtx = ctx
          }
        })
      )
      await capturedCtx.storage.kv.set('settings.mode', 'custom')
      fs.mkdirSync(capturedCtx.paths.data, { recursive: true })
      fs.writeFileSync(path.join(capturedCtx.paths.data, 'locked.dat'), 'busy')

      broadcastSpy.mockClear()
      fs.chmodSync(capturedCtx.paths.data, 0o500)

      try {
        await expect(managerFor(pluginId).clearData(pluginId)).rejects.toThrow(
          /Plugin database storage was cleared; failed to clear plugin directory/i
        )
      } finally {
        fs.chmodSync(capturedCtx.paths.data, 0o700)
      }

      expect(pluginStorageService.getKv(pluginId, 'settings.mode')).toBeUndefined()
      expect(broadcastSpy).toHaveBeenCalledWith(
        'plugin.storage_cleared',
        expect.objectContaining({
          pluginId,
          scope: 'data',
          generation: 1,
          cacheEpoch: expect.any(Number),
          bootId: expect.any(String)
        })
      )
      const summary = service.getRuntime(pluginId)
      expect(summary?.runtimeState).toBe('active')
      expect(broadcastSpy).toHaveBeenCalledWith(
        'plugin.state_changed',
        expect.objectContaining({
          id: pluginId,
          installState: 'installed-enabled',
          runtimeState: 'active',
          generation: summary.generation,
          revision: expect.any(Number)
        })
      )
    })

    it('broadcasts incremented revision and generation after clearData so multiple open windows renew their trusted callers', async () => {
      const pluginId = 'fixture.clear.windows'
      await service.registerPlugin(defineServerPlugin({ id: pluginId, setup() {} }))
      const manager = managerFor(pluginId)

      const initialSummary = manager.listPlugins().find((item) => item.id === pluginId)!
      expect(initialSummary.runtimeState).toBe('active')
      const initialGeneration = initialSummary.generation
      const initialRevision = initialSummary.revision ?? 0

      // Simulate two open windows that synced the initial plugin list before clearData.
      const windowStates = [
        { id: 'win-1', generation: initialGeneration, revision: initialRevision },
        { id: 'win-2', generation: initialGeneration, revision: initialRevision }
      ]
      for (const win of windowStates) {
        expect(service.resolveTrustedPluginCaller(pluginId, win.generation)).toMatchObject({ ok: true })
      }

      broadcastSpy.mockClear()
      await manager.clearData(pluginId)

      const stateChangedCalls = broadcastSpy.mock.calls.filter(([channel]) => channel === 'plugin.state_changed')
      expect(stateChangedCalls).toHaveLength(1)
      const update = stateChangedCalls[0][1] as {
        id: string
        installState: string
        runtimeState: string
        generation: number
        revision: number
      }
      expect(update).toMatchObject({
        id: pluginId,
        installState: 'installed-enabled',
        runtimeState: 'active'
      })
      expect(update.generation).toBeGreaterThan(initialGeneration)
      expect(update.revision).toBeGreaterThan(initialRevision)

      // Old captured generations from both open windows are fenced out by Main.
      for (const win of windowStates) {
        expect(service.resolveTrustedPluginCaller(pluginId, win.generation)).toMatchObject({
          ok: false,
          error: expect.objectContaining({ code: PluginErrorCode.UNAVAILABLE })
        })
      }

      // Both windows adopt the broadcasted generation and resume trusted calls cleanly.
      for (const win of windowStates) {
        if (update.revision > win.revision) {
          win.revision = update.revision
          win.generation = update.generation
        }
        expect(service.resolveTrustedPluginCaller(pluginId, win.generation)).toMatchObject({
          ok: true,
          caller: { kind: 'plugin', pluginId, generation: update.generation }
        })
      }
    })

    it('enforces consistent settings key bounds up to MAX_PLUGIN_SETTING_KEY_LENGTH and rejects or filters reserved keys safely', async () => {
      const pluginId = 'fixture.settings.bounds'
      await service.registerPlugin(defineServerPlugin({ id: pluginId, setup() {} }))

      const maxKey = 'k'.repeat(MAX_PLUGIN_SETTING_KEY_LENGTH)
      expect(
        pluginRequestSchemas['plugin.settings.set'].input.safeParse({
          pluginId,
          key: maxKey,
          value: 'ok',
          generation: 0
        }).success
      ).toBe(true)
      service.setPluginSetting(pluginId, maxKey, 'ok', 0)
      expect(service.getPluginSettings(pluginId)).toEqual({ generation: 0, values: { [maxKey]: 'ok' } })

      const tooLongKey = 'k'.repeat(MAX_PLUGIN_SETTING_KEY_LENGTH + 1)
      expect(
        pluginRequestSchemas['plugin.settings.set'].input.safeParse({
          pluginId,
          key: tooLongKey,
          value: 'no',
          generation: 0
        }).success
      ).toBe(false)
      expect(() => service.setPluginSetting(pluginId, tooLongKey, 'no', 0)).toThrowError(PluginError)

      for (const reserved of ['__proto__', 'constructor', 'prototype']) {
        expect(
          pluginRequestSchemas['plugin.settings.set'].input.safeParse({
            pluginId,
            key: reserved,
            value: { polluted: true },
            generation: 0
          }).success
        ).toBe(false)
        expect(() => service.setPluginSetting(pluginId, reserved, { polluted: true }, 0)).toThrowError(PluginError)
      }

      // Even if SQLite holds a manually injected reserved key row, getPluginSettings skips it safely.
      pluginStorageService.setKv(pluginId, 'settings.__proto__', { polluted: true })
      const { values: loaded } = service.getPluginSettings(pluginId)
      expect(Object.hasOwn(loaded, '__proto__')).toBe(false)
      expect(loaded.polluted).toBeUndefined()
    })

    it.each([undefined, -1, 0.5, Number.MAX_SAFE_INTEGER + 1])(
      'rejects invalid settings generation %s',
      (generation) => {
        const input = { pluginId: 'fixture.settings.bounds', key: 'mode', value: 'ok' }
        const result = pluginRequestSchemas['plugin.settings.set'].input.safeParse(
          generation === undefined ? input : { ...input, generation }
        )
        expect(result.success).toBe(false)
      }
    )

    it('serializes concurrent clearPluginData calls across held async teardown without provider conflict', async () => {
      const pluginId = 'fixture.clear.concurrent'
      let activationCount = 0
      let teardownCount = 0
      let enteredFirstTeardown!: () => void
      const firstTeardownStarted = new Promise<void>((resolve) => {
        enteredFirstTeardown = resolve
      })
      let releaseFirstTeardown!: () => void
      const firstTeardownGate = new Promise<void>((resolve) => {
        releaseFirstTeardown = resolve
      })

      await service.registerPlugin(
        defineServerPlugin({
          id: pluginId,
          setup(ctx) {
            activationCount += 1
            const genNum = activationCount
            ctx.registerProvider(fixtureDemoProviderToken, {
              id: `${pluginId}.provider`,
              label: `gen-${genNum}`
            })
            ctx.onDispose(async () => {
              teardownCount += 1
              if (genNum === 1) {
                enteredFirstTeardown()
                await firstTeardownGate
              }
            })
          }
        })
      )

      const manager = managerFor(pluginId)
      const firstClear = manager.clearData(pluginId)
      await firstTeardownStarted

      // Launch second clearPluginData while first teardown is still draining.
      const secondClear = manager.clearData(pluginId)
      await Promise.resolve()
      releaseFirstTeardown()

      await Promise.all([firstClear, secondClear])

      expect(teardownCount).toBe(2)
      expect(activationCount).toBe(3)
      expect(service.getProvider(fixtureDemoProviderToken, `${pluginId}.provider`)?.label).toBe('gen-3')
      const summary = service.getRuntime(pluginId)
      expect(summary).toMatchObject({
        runtimeState: 'active'
      })
      expect(summary?.lastError).toBeUndefined()
    })

    // Catches two plugins registering identical local provider IDs colliding or disposing each other's registrations.
    it('scopes provider registration and disposal to (pluginId, providerId)', async () => {
      await service.registerPlugin(
        defineServerPlugin({
          id: 'plugin.alpha',
          setup(ctx) {
            ctx.registerProvider(fixtureDemoProviderToken, { id: 'copy', label: 'Alpha Copy' })
          }
        })
      )
      await service.registerPlugin(
        defineServerPlugin({
          id: 'plugin.beta',
          setup(ctx) {
            ctx.registerProvider(fixtureDemoProviderToken, { id: 'copy', label: 'Beta Copy' })
          }
        })
      )

      expect(service.getProviderEntries(fixtureDemoProviderToken)).toEqual([
        { pluginId: 'plugin.alpha', provider: { id: 'copy', label: 'Alpha Copy' } },
        { pluginId: 'plugin.beta', provider: { id: 'copy', label: 'Beta Copy' } }
      ])
      expect(service.getProvider(fixtureDemoProviderToken, 'copy', 'plugin.alpha')?.label).toBe('Alpha Copy')
      expect(service.getProvider(fixtureDemoProviderToken, 'copy', 'plugin.beta')?.label).toBe('Beta Copy')

      await service.deactivatePlugin('plugin.alpha')
      expect(service.getProvider(fixtureDemoProviderToken, 'copy', 'plugin.alpha')).toBeUndefined()
      expect(service.getProvider(fixtureDemoProviderToken, 'copy', 'plugin.beta')?.label).toBe('Beta Copy')
      expect(service.getProviderEntries(fixtureDemoProviderToken)).toEqual([
        { pluginId: 'plugin.beta', provider: { id: 'copy', label: 'Beta Copy' } }
      ])

      const duplicate = await service.registerPlugin(
        defineServerPlugin({
          id: 'plugin.dup',
          setup(ctx) {
            ctx.registerProvider(fixtureDemoProviderToken, { id: 'copy', label: 'First' })
            ctx.registerProvider(fixtureDemoProviderToken, { id: 'copy', label: 'Second' })
          }
        })
      )
      expect(duplicate.runtimeState).toBe('faulted')
      expect(duplicate.lastError).toMatch(/already registered/)
    })
  })

  it('aborts in-flight tracked operations on disable, keeps plugin handles usable during compensation, rejects new dispatches while draining, and fences handles once drained', async () => {
    const pluginId = 'fixture.tracked.op'
    let capturedCtx!: ServerPluginContext
    await service.registerPlugin(
      defineServerPlugin({
        id: pluginId,
        setup(ctx) {
          capturedCtx = ctx
        }
      })
    )

    let enteredOp!: () => void
    const opStarted = new Promise<void>((resolve) => {
      enteredOp = resolve
    })
    let releaseCompensation!: () => void
    const compensationGate = new Promise<void>((resolve) => {
      releaseCompensation = resolve
    })

    let abortedOnDisable = false
    let cleanupShellEnvWorked = false

    const inFlight = service.runPluginOperation(pluginId, async (ctx) => {
      enteredOp()
      await new Promise<void>((resolve) => {
        ctx.signal.addEventListener(
          'abort',
          () => {
            abortedOnDisable = true
            resolve()
          },
          { once: true }
        )
      })
      await compensationGate
      // Compensation still uses ctx.system before generation fencing closes the session.
      const env = await capturedCtx.system.shellEnv()
      cleanupShellEnvWorked = typeof env === 'object'
      return 'compensated'
    })

    await opStarted
    const disablePromise = service.deactivatePlugin(pluginId)
    await vi.waitFor(() => expect(abortedOnDisable).toBe(true))

    // New operations while draining must fail immediately without dispatching.
    await expect(service.runPluginOperation(pluginId, async () => 'late')).rejects.toMatchObject({
      code: PluginErrorCode.UNAVAILABLE
    })

    let disableFinishedEarly = false
    void disablePromise.then(() => {
      disableFinishedEarly = true
    })
    await Promise.resolve()
    expect(disableFinishedEarly).toBe(false)

    releaseCompensation()
    expect(await inFlight).toBe('compensated')
    await disablePromise
    expect(cleanupShellEnvWorked).toBe(true)

    // Once drained, stale system/storage handles are fenced.
    await expect(capturedCtx.system.shellEnv()).rejects.toMatchObject({
      code: PluginErrorCode.UNAVAILABLE
    })
  })

  it('activates every real built-in server plugin without undeclared hook or setup faults', async () => {
    const builtins = registerBuiltinPlugins.getBuiltinServerPlugins()
    const ids = builtins.map((mod) => mod.id)
    for (const id of ['builtin.vcs', 'builtin.github', 'cherry.git', 'cherry.github']) expect(ids).not.toContain(id)

    for (const mod of builtins) {
      const summary = await service.registerPlugin(mod)
      expect(summary.runtimeState, `${mod.id} faulted: ${summary.lastError ?? 'unknown error'}`).toBe('active')
      expect(summary.lastError).toBeUndefined()
    }

    for (const mod of builtins) {
      await service.deactivatePlugin(mod.id)
      expect(service.getRuntime(mod.id).runtimeState).toBe('disposed')
    }
  })

  it('broadcasts committed cacheEpoch even when purgePluginCacheDirectory throws', async () => {
    const pluginId = 'fixture.clear-broadcast-on-fs-error'
    await service.registerPlugin(
      defineServerPlugin({
        id: pluginId,
        setup() {}
      })
    )
    const ipc = application.get('IpcApiService')
    vi.mocked(ipc.broadcast).mockClear()
    const purgeSpy = vi.spyOn(service, 'purgePluginCacheDirectory').mockImplementation(() => {
      throw new Error('Simulated EBUSY')
    })

    expect(() => service.clearPluginCache(pluginId)).toThrowError('Simulated EBUSY')
    expect(ipc.broadcast).toHaveBeenCalledWith(
      'plugin.storage_cleared',
      expect.objectContaining({
        pluginId,
        scope: 'cache',
        cacheEpoch: 1,
        bootId: expect.any(String)
      })
    )
    purgeSpy.mockRestore()
  })

  it('registers a Main CacheService write validator that rejects stale or unversioned plugin shared-cache commits', async () => {
    const pluginId = 'fixture.shared-fence'
    let registeredValidator: ((key: string, value: unknown) => boolean) | undefined
    const priorImpl = vi.mocked(application.get).getMockImplementation()
    const memory = application.get('CacheService')
    vi.mocked(application.get).mockImplementation((name: any) => {
      if (name === 'CacheService') {
        return {
          createMemoryScope: memory.createMemoryScope.bind(memory),
          setSharedWriteValidator: (fn?: (key: string, value: unknown) => boolean) => {
            registeredValidator = fn
          }
        } as any
      }
      return priorImpl?.(name)
    })
    try {
      await service.registerPlugin(
        defineServerPlugin({
          id: pluginId,
          setup() {}
        })
      )
      service.clearPluginCache(pluginId)
      expect(registeredValidator).toBeTypeOf('function')
      const key = pluginUiSharedCacheEntryKey(pluginId, 'tab')
      // Unversioned write, stale cacheEpoch (0 < 1), and drifted future cacheEpoch (2 > 1) MUST be dropped at Main.
      expect(registeredValidator!(key, { value: 'stale' })).toBe(false)
      expect(registeredValidator!(key, { value: 'stale', cacheEpoch: 0 })).toBe(false)
      expect(registeredValidator!(key, { value: 'drifted-future', cacheEpoch: 2 })).toBe(false)
      // Exact current epoch (1 === 1) and non-plugin keys MUST be accepted.
      expect(registeredValidator!(key, { value: 'fresh', cacheEpoch: 1 })).toBe(true)
      expect(registeredValidator!('ui.other_key', 'any')).toBe(true)
    } finally {
      if (priorImpl) vi.mocked(application.get).mockImplementation(priorImpl)
    }
  })
})
