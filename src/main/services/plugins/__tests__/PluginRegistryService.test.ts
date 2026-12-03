import { setupTestDatabase } from '@test-helpers/db'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { application } from '@application'
import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import {
  type CallContext,
  defineCollectorHook,
  defineProvider,
  defineServerPlugin,
  implement,
  oc,
  type ServerPluginContext
} from '@cherrystudio/plugin-sdk/server'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { BaseService } from '@main/core/lifecycle'
import { pluginHandlers } from '@main/ipc/handlers/plugin'
import { pluginRequestSchemas } from '@shared/ipc/schemas/plugin'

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
  let disabledPluginIds: string[]
  let broadcastSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    BaseService.resetInstances()
    persistStore = {}
    disabledPluginIds = []
    broadcastSpy = vi.fn()
    const container = application.getContainer()
    vi.spyOn(application, 'get').mockImplementation((name: string) => {
      if (name === 'CacheService') {
        return {
          getPersist: (key: string) => (key === 'plugin.persist_cache' ? persistStore : undefined),
          setPersist: (key: string, val: typeof persistStore) => {
            if (key === 'plugin.persist_cache') persistStore = val
          }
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

  describe('ctx.storage, ctx.secrets, generation fence, and plugin.clear_data IPC', () => {
    setupTestDatabase()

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

      const firstCtxA = contextsA[0]
      await firstCtxA.storage.kv.set('cursor', { page: 1 })
      await firstCtxA.storage.entity.set('session', 'sess-1', 'binding', 'primary', { branch: 'feat/a' })
      await firstCtxA.secrets.set('api_token', 'tok-a')
      firstCtxA.persistCache.set('temp', 'cached-a')

      await ctxB.storage.kv.set('cursor', { page: 99 })
      await ctxB.secrets.set('api_token', 'tok-b')

      // Strict per-plugin isolation
      expect((await firstCtxA.storage.kv.get('cursor'))?.value).toEqual({ page: 1 })
      expect((await ctxB.storage.kv.get('cursor'))?.value).toEqual({ page: 99 })
      expect(await firstCtxA.secrets.get('api_token')).toBe('tok-a')
      expect(await ctxB.secrets.get('api_token')).toBe('tok-b')

      // clear_cache clears cache only, preserving SQLite storage & secrets
      service.clearPluginCache('fixture.persist.a')
      expect(firstCtxA.persistCache.get('temp')).toBeUndefined()
      expect((await firstCtxA.storage.kv.get('cursor'))?.value).toEqual({ page: 1 })
      expect(await firstCtxA.secrets.get('api_token')).toBe('tok-a')

      // Disable preserves durable SQLite data & secrets while fencing stale handles immediately
      await service.disablePlugin('fixture.persist.a')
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
      await service.enablePlugin('fixture.persist.a')
      const secondCtxA = contextsA[1]
      expect((await secondCtxA.storage.kv.get('cursor'))?.value).toEqual({ page: 1 })
      await expect(firstCtxA.storage.kv.get('cursor')).rejects.toBeInstanceOf(PluginError)

      // Wire plugin.clear_data IPC handler (default preserves secrets and restarts active plugin cleanly)
      const baseGet = vi.mocked(application.get).getMockImplementation()!
      vi.spyOn(application, 'get').mockImplementation((name) =>
        name === 'PluginRegistryService' ? service : baseGet(name)
      )

      await pluginHandlers['plugin.clear_data']({ pluginId: 'fixture.persist.a' }, {} as never)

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
      await pluginHandlers['plugin.settings.set'](
        { pluginId: 'fixture.persist.a', key: 'mode.default', value: 'strict' },
        {} as never
      )
      expect((await fourthCtxA.storage.kv.get('settings.mode.default'))?.value).toBe('strict')
      await service.disablePlugin('fixture.persist.a')
      await pluginHandlers['plugin.settings.set'](
        { pluginId: 'fixture.persist.a', key: 'mode.flag', value: true },
        {} as never
      )
      expect(await pluginHandlers['plugin.settings.get']({ pluginId: 'fixture.persist.a' }, {} as never)).toEqual({
        'mode.default': 'strict',
        'mode.flag': true
      })
    })
  })
})
