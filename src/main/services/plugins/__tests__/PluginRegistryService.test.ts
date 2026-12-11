import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { application } from '@application'
import { PluginErrorCode } from '@cherrystudio/plugin-sdk'
import {
  type CallContext,
  defineCollectorHook,
  defineProvider,
  defineServerPlugin,
  implement,
  oc,
  type ServerPluginContext
} from '@cherrystudio/plugin-sdk/server'
import { BaseService } from '@main/core/lifecycle'

import { PluginRegistryService } from '../PluginRegistryService'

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
  let persistStore: Record<string, Record<string, { value: unknown; expiresAt?: number }>>
  let setPersistSpy: ReturnType<typeof vi.fn>
  let disabledPluginIds: string[]
  let broadcastSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    BaseService.resetInstances()
    persistStore = {}
    setPersistSpy = vi.fn((key: string, val: typeof persistStore) => {
      if (key === 'plugin.persist_cache') persistStore = val
    })
    disabledPluginIds = []
    broadcastSpy = vi.fn()
    const container = application.getContainer()
    vi.spyOn(application, 'get').mockImplementation((name: string) => {
      if (name === 'CacheService') {
        return {
          getPersist: (key: string) => (key === 'plugin.persist_cache' ? persistStore : undefined),
          setPersist: setPersistSpy
        } as any
      }
      if (name === 'PreferenceService') {
        return {
          get: (key: string) => (key === 'feature.plugins.disabled_ids' ? disabledPluginIds : undefined),
          set: vi.fn(async (key: string, val: string[]) => {
            if (key === 'feature.plugins.disabled_ids') disabledPluginIds = [...val]
          })
        } as any
      }
      if (name === 'IpcApiService') {
        return { broadcast: broadcastSpy } as any
      }
      return container.get(name)
    })
    service = new PluginRegistryService()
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

    const summary = await service.registerPlugin(plugin, { builtin: true })
    expect(summary).toMatchObject({
      id: 'fixture.alpha',
      builtin: true,
      installState: 'installed-enabled',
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
    await service.registerPlugin(consumer, { builtin: true })
    expect(await service.invokeRpc({ pluginId: 'fixture.beta', path: ['listLabels'], input: undefined })).toEqual({
      ok: true,
      data: ['Alpha Provider']
    })
    const contexts = await service
      .getHooks()
      .runCollector(demoContextHook, { target: '/workspace' }, (id, gen) => service.makeHookContext(id, gen))
    expect(contexts).toEqual([{ id: 'alpha.summary', content: 'target:/workspace' }])

    capturedCtx.persistCache.set('entry:1', { value: 'saved' })
    expect(capturedCtx.persistCache.get('entry:1')).toEqual({ value: 'saved' })

    const inFlight = service.invokeRpc({
      pluginId: 'fixture.alpha',
      path: ['waitForever'],
      input: undefined,
      callId: 'c1'
    })
    await enteredInFlight
    const disabled = await service.disablePlugin('fixture.alpha')
    expect(disabled.installState).toBe('installed-disabled')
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
    capturedCtx.persistCache.set('zombie', true)
    capturedCtx.events.emit('status', { dirty: true }, { resourceId: 'r1' })
    expect(broadcastSpy).not.toHaveBeenCalledWith('plugin.event', expect.anything())
    expect(persistStore['fixture.alpha']?.['zombie']).toBeUndefined()
    expect(persistStore['fixture.alpha']?.['entry:1']?.value).toEqual({ value: 'saved' })

    service.clearPluginCache('fixture.alpha')
    expect(persistStore['fixture.alpha']).toBeUndefined()
    expect(broadcastSpy).toHaveBeenCalledWith('plugin.storage_cleared', {
      pluginId: 'fixture.alpha',
      scope: 'cache'
    })
  })

  it('persists disabled plugin IDs across service restarts, broadcasts state changes, and preserves state on preference failure', async () => {
    const mod = defineServerPlugin({ id: 'fixture.toggle', setup() {} })
    await service.registerPlugin(mod, { builtin: true })

    await service.disablePlugin('fixture.toggle')
    expect(disabledPluginIds).toEqual(['fixture.toggle'])
    expect(broadcastSpy).toHaveBeenCalledWith(
      'plugin.state_changed',
      expect.objectContaining({ id: 'fixture.toggle', installState: 'installed-disabled', runtimeState: 'disposed' })
    )

    // Simulated restart: reading persisted disabled IDs keeps the plugin disabled
    BaseService.resetInstances()
    const restarted = new PluginRegistryService()
    const restoredSummary = await restarted.registerPlugin(mod, {
      builtin: true,
      enabled: !disabledPluginIds.includes(mod.id)
    })
    expect(restoredSummary.installState).toBe('installed-disabled')
    expect(restoredSummary.runtimeState).toBe('dormant')

    // Re-enable clears persisted disabled ID
    await restarted.enablePlugin('fixture.toggle')
    expect(disabledPluginIds).toEqual([])
    expect(broadcastSpy).toHaveBeenCalledWith(
      'plugin.state_changed',
      expect.objectContaining({ id: 'fixture.toggle', installState: 'installed-enabled', runtimeState: 'active' })
    )

    // Preference write failure must leave installState and runtime untouched
    const baseGet = vi.mocked(application.get).getMockImplementation()!
    vi.spyOn(application, 'get').mockImplementation((name) => {
      if (name === 'PreferenceService') {
        return {
          get: () => [],
          set: vi.fn(async () => {
            throw new Error('disk full')
          })
        } as any
      }
      return baseGet(name)
    })

    await expect(restarted.disablePlugin('fixture.toggle')).rejects.toThrow('disk full')
    const afterFailure = restarted.listPlugins().find((item) => item.id === 'fixture.toggle')
    expect(afterFailure?.installState).toBe('installed-enabled')
    expect(afterFailure?.runtimeState).toBe('active')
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

    const collected = await service
      .getHooks()
      .runCollector(demoContextHook, { target: '/workspace' }, (id, gen) => service.makeHookContext(id, gen))
    expect(collected).toEqual([])
  })

  it('rejects malformed plugin IDs and supports UI-only canonical Main descriptors without setup', async () => {
    await expect(service.registerPlugin(defineServerPlugin({ id: 'bad:plugin..id' }))).rejects.toMatchObject({
      code: PluginErrorCode.INVALID_ARGUMENT
    })

    const uiOnlySummary = await service.registerPlugin(
      defineServerPlugin({ id: 'fixture.ui-only', version: '1.2.3' }),
      { builtin: true }
    )
    expect(uiOnlySummary).toMatchObject({
      id: 'fixture.ui-only',
      version: '1.2.3',
      builtin: true,
      installState: 'installed-enabled',
      runtimeState: 'active',
      generation: 1
    })

    const disabled = await service.disablePlugin('fixture.ui-only')
    expect(disabled).toMatchObject({
      id: 'fixture.ui-only',
      installState: 'installed-disabled',
      runtimeState: 'disposed'
    })
    expect(disabledPluginIds).toEqual(['fixture.ui-only'])

    const enabled = await service.enablePlugin('fixture.ui-only')
    expect(enabled).toMatchObject({
      id: 'fixture.ui-only',
      installState: 'installed-enabled',
      runtimeState: 'active'
    })
    expect(disabledPluginIds).toEqual([])

    service.clearPluginCache('fixture.ui-only')
    expect(broadcastSpy).toHaveBeenCalledWith('plugin.storage_cleared', {
      pluginId: 'fixture.ui-only',
      scope: 'cache'
    })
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

    const registerPromise = service.registerPlugin(racePlugin, { builtin: true })
    await Promise.resolve()

    const disabled = await service.disablePlugin('fixture.deferred')
    expect(disabled.generation).toBe(2)
    expect(disabled.runtimeState).toBe('disposed')

    const enabled = await service.enablePlugin('fixture.deferred')
    expect(enabled.generation).toBe(3)
    expect(enabled.runtimeState).toBe('active')

    releaseSetup1()
    await registerPromise

    expect(lateOnDispose1).toHaveBeenCalledTimes(1)
    expect(returnedTeardown1).toHaveBeenCalledTimes(1)
    expect(onDispose3).not.toHaveBeenCalled()
    expect(service.getProvider(fixtureDemoProviderToken, 'fixture.deferred')).toBeUndefined()
    expect(
      await service
        .getHooks()
        .runCollector(demoContextHook, { target: '/workspace' }, (id, gen) => service.makeHookContext(id, gen))
    ).toEqual([])
    expect(await service.invokeRpc({ pluginId: 'fixture.deferred', path: ['status'], input: undefined })).toEqual({
      ok: true,
      data: { gen: 3 }
    })

    const afterGen3 = service.listPlugins().find((item) => item.id === 'fixture.deferred')
    expect(afterGen3).toMatchObject({ generation: 3, runtimeState: 'active', installState: 'installed-enabled' })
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

    await service.disablePlugin('fixture.deferred.reject')
    const enabled = await service.enablePlugin('fixture.deferred.reject')
    expect(enabled).toMatchObject({ generation: 3, runtimeState: 'active', installState: 'installed-enabled' })

    rejectSetup1(new Error('stale gen-1 boom'))
    await registerPromise

    const current = service.listPlugins().find((item) => item.id === 'fixture.deferred.reject')
    expect(current).toMatchObject({
      generation: 3,
      runtimeState: 'active',
      installState: 'installed-enabled'
    })
    expect(current?.lastError).toBeUndefined()
    expect(await service.invokeRpc({ pluginId: 'fixture.deferred.reject', path: ['ping'], input: undefined })).toEqual({
      ok: true,
      data: 'alive-gen-3'
    })
  })

  it('isolates persistCache keys from Object.prototype across get, set, delete, and eviction', async () => {
    let ctx!: ServerPluginContext
    await service.registerPlugin(
      defineServerPlugin({
        id: 'fixture.persist-proto',
        setup(pluginCtx) {
          ctx = pluginCtx
        }
      })
    )

    expect(ctx.persistCache.get('toString')).toBeUndefined()
    expect(ctx.persistCache.get('constructor')).toBeUndefined()
    expect(ctx.persistCache.get('__proto__')).toBeUndefined()

    setPersistSpy.mockClear()
    ctx.persistCache.delete('toString')
    ctx.persistCache.delete('__proto__')
    expect(setPersistSpy).not.toHaveBeenCalled()

    ctx.persistCache.set('__proto__', { token: 'proto-secret' })
    ctx.persistCache.set('toString', 'str-val')
    ctx.persistCache.set('constructor', 'ctor-val')
    expect(ctx.persistCache.get('__proto__')).toEqual({ token: 'proto-secret' })
    expect(ctx.persistCache.get('toString')).toBe('str-val')
    expect(ctx.persistCache.get('constructor')).toBe('ctor-val')

    persistStore = JSON.parse(JSON.stringify(persistStore)) as typeof persistStore
    expect(ctx.persistCache.get('__proto__')).toEqual({ token: 'proto-secret' })
    expect(ctx.persistCache.get('toString')).toBe('str-val')

    ctx.persistCache.delete('__proto__')
    ctx.persistCache.delete('toString')
    expect(ctx.persistCache.get('__proto__')).toBeUndefined()
    expect(ctx.persistCache.get('toString')).toBeUndefined()
    expect(ctx.persistCache.get('constructor')).toBe('ctor-val')

    ctx.persistCache.clear()
    for (let i = 0; i < 500; i++) {
      ctx.persistCache.set(`entry:${i}`, i)
    }
    ctx.persistCache.set('toString', 'cap-str')
    ctx.persistCache.set('__proto__', 'cap-proto')
    expect(Object.keys(persistStore['fixture.persist-proto'])).toHaveLength(500)
    expect(ctx.persistCache.get('entry:0')).toBeUndefined()
    expect(ctx.persistCache.get('entry:1')).toBeUndefined()
    expect(ctx.persistCache.get('toString')).toBe('cap-str')
    expect(ctx.persistCache.get('__proto__')).toBe('cap-proto')
  })

  it('isolates persistCache buckets when pluginId matches an Object.prototype property', async () => {
    let ctx!: ServerPluginContext
    await service.registerPlugin(
      defineServerPlugin({
        id: 'constructor',
        setup(pluginCtx) {
          ctx = pluginCtx
        }
      })
    )

    persistStore = {}
    expect(ctx.persistCache.get('k')).toBeUndefined()

    setPersistSpy.mockClear()
    service.clearPluginCache('constructor')
    expect(setPersistSpy).not.toHaveBeenCalled()

    ctx.persistCache.set('k', 'v')
    expect(ctx.persistCache.get('k')).toBe('v')

    setPersistSpy.mockClear()
    service.clearPluginCache('constructor')
    expect(setPersistSpy).toHaveBeenCalledTimes(1)
    expect(ctx.persistCache.get('k')).toBeUndefined()
  })
})
