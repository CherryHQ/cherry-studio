import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { application } from '@application'
import { MAX_PLUGIN_SETTING_KEY_LENGTH, PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import {
  type CallContext,
  defineCollectorHook,
  defineProvider,
  defineServerPlugin,
  implement,
  oc,
  type ServerPluginContext
} from '@cherrystudio/plugin-sdk/server'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { BaseService } from '@main/core/lifecycle'
import { PluginManagerService } from '@main/features/plugins'
import { pluginHandlers } from '@main/ipc/handlers/plugin'
import { pluginRequestSchemas } from '@shared/ipc/schemas/plugin'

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
  let persistStore: Record<string, Record<string, { value: unknown; expiresAt?: number }>>
  let disabledPluginIds: string[]
  let broadcastSpy: ReturnType<typeof vi.fn>
  let tempRoot: string

  beforeEach(() => {
    BaseService.resetInstances()
    persistStore = {}
    disabledPluginIds = []
    broadcastSpy = vi.fn()
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-registry-test-'))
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
          set: (key: string, val: string[]) => {
            if (key === 'feature.plugins.disabled_ids') disabledPluginIds = val
          }
        } as any
      }
      if (name === 'IpcApiService') {
        return { broadcast: broadcastSpy } as any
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
  })

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true })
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
    expect(broadcastSpy).toHaveBeenCalledWith('plugin.state_changed', disabled)
    expect(disabledPluginIds).toEqual(['fixture.alpha'])
    broadcastSpy.mockClear()

    capturedCtx.persistCache.set('zombie', true)
    capturedCtx.events.emit('status', { dirty: true }, { resourceId: 'r1' })
    expect(broadcastSpy).not.toHaveBeenCalled()
    expect(persistStore['fixture.alpha']?.['zombie']).toBeUndefined()
    expect(persistStore['fixture.alpha']?.['entry:1']?.value).toEqual({ value: 'saved' })

    service.clearPluginCache('fixture.alpha')
    expect(persistStore['fixture.alpha']).toBeUndefined()
    expect(broadcastSpy).toHaveBeenCalledWith('plugin.storage_cleared', {
      pluginId: 'fixture.alpha',
      scope: 'cache'
    })
  })

  it('persists disabled plugin IDs across service restarts and broadcasts state changes', async () => {
    const builtinFixture = defineServerPlugin({ id: 'fixture.builtin', setup() {} })
    const builtinSpy = vi.spyOn(registerBuiltinPlugins, 'getBuiltinServerPlugins').mockReturnValue([builtinFixture])
    try {
      await (service as unknown as { onReady(): Promise<void> }).onReady()
      const [firstBuiltin] = service.listPlugins()
      expect(firstBuiltin).toBeDefined()
      expect(firstBuiltin.installState).toBe('installed-enabled')
      expect(disabledPluginIds).toEqual([])

      const disabled = await service.disablePlugin(firstBuiltin.id)
      expect(disabledPluginIds).toEqual([firstBuiltin.id])
      expect(broadcastSpy).toHaveBeenCalledWith('plugin.state_changed', disabled)

      // Simulated restart: tear down first instance and boot a fresh service reading persisted disabled IDs.
      await (service as unknown as { onDestroy(): Promise<void> }).onDestroy()
      BaseService.resetInstances()
      const restarted = new PluginRegistryService()
      await (restarted as unknown as { onReady(): Promise<void> }).onReady()
      const afterRestart = restarted.listPlugins().find((item) => item.id === firstBuiltin.id)
      expect(afterRestart).toMatchObject({
        id: firstBuiltin.id,
        installState: 'installed-disabled',
        runtimeState: 'dormant'
      })

      const enabled = await restarted.enablePlugin(firstBuiltin.id)
      expect(disabledPluginIds).toEqual([])
      expect(enabled.installState).toBe('installed-enabled')
      expect(enabled.runtimeState).toBe('active')
      expect(broadcastSpy).toHaveBeenCalledWith('plugin.state_changed', enabled)

      await (restarted as unknown as { onDestroy(): Promise<void> }).onDestroy()
    } finally {
      builtinSpy.mockRestore()
    }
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
    expect(broadcastSpy).toHaveBeenCalledWith('plugin.storage_cleared', {
      pluginId: 'fixture.paths.a',
      scope: 'data'
    })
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
      const manager = new PluginManagerService()
      const baseGet = vi.mocked(application.get).getMockImplementation()!
      vi.spyOn(application, 'get').mockImplementation((name) => {
        if (name === 'PluginRegistryService') return service
        if (name === 'PluginManagerService') return manager
        return baseGet(name)
      })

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
        await expect(service.clearPluginData(pluginId)).rejects.toThrow(
          /Plugin database storage was cleared; failed to clear plugin directory/i
        )
      } finally {
        fs.chmodSync(capturedCtx.paths.data, 0o700)
      }

      expect(pluginStorageService.getKv(pluginId, 'settings.mode')).toBeUndefined()
      expect(broadcastSpy).toHaveBeenCalledWith('plugin.storage_cleared', {
        pluginId,
        scope: 'data'
      })
      const summary = service.listPlugins().find((item) => item.id === pluginId)
      expect(summary?.installState).toBe('installed-enabled')
      expect(summary?.runtimeState).toBe('active')
    })

    it('enforces consistent settings key bounds up to MAX_PLUGIN_SETTING_KEY_LENGTH and rejects or filters reserved keys safely', async () => {
      const pluginId = 'fixture.settings.bounds'
      await service.registerPlugin(defineServerPlugin({ id: pluginId, setup() {} }))

      const maxKey = 'k'.repeat(MAX_PLUGIN_SETTING_KEY_LENGTH)
      expect(
        pluginRequestSchemas['plugin.settings.set'].input.safeParse({ pluginId, key: maxKey, value: 'ok' }).success
      ).toBe(true)
      service.setPluginSetting(pluginId, maxKey, 'ok')
      expect(service.getPluginSettings(pluginId)).toEqual({ [maxKey]: 'ok' })

      const tooLongKey = 'k'.repeat(MAX_PLUGIN_SETTING_KEY_LENGTH + 1)
      expect(
        pluginRequestSchemas['plugin.settings.set'].input.safeParse({ pluginId, key: tooLongKey, value: 'no' }).success
      ).toBe(false)
      expect(() => service.setPluginSetting(pluginId, tooLongKey, 'no')).toThrowError(PluginError)

      for (const reserved of ['__proto__', 'constructor', 'prototype']) {
        expect(
          pluginRequestSchemas['plugin.settings.set'].input.safeParse({
            pluginId,
            key: reserved,
            value: { polluted: true }
          }).success
        ).toBe(false)
        expect(() => service.setPluginSetting(pluginId, reserved, { polluted: true })).toThrowError(PluginError)
      }

      // Even if SQLite holds a manually injected reserved key row, getPluginSettings skips it safely.
      pluginStorageService.setKv(pluginId, 'settings.__proto__', { polluted: true })
      const loaded = service.getPluginSettings(pluginId)
      expect(Object.hasOwn(loaded, '__proto__')).toBe(false)
      expect(loaded.polluted).toBeUndefined()
    })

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

      const firstClear = service.clearPluginData(pluginId)
      await firstTeardownStarted

      // Launch second clearPluginData while first teardown is still draining.
      const secondClear = service.clearPluginData(pluginId)
      await Promise.resolve()
      releaseFirstTeardown()

      await Promise.all([firstClear, secondClear])

      expect(teardownCount).toBe(2)
      expect(activationCount).toBe(3)
      expect(service.getProvider(fixtureDemoProviderToken, `${pluginId}.provider`)?.label).toBe('gen-3')
      const summary = service.listPlugins().find((item) => item.id === pluginId)
      expect(summary).toMatchObject({
        installState: 'installed-enabled',
        runtimeState: 'active'
      })
      expect(summary?.lastError).toBeUndefined()
    })

    it('preserves previous installState and runtime when preference persistence fails on toggle', async () => {
      const pluginId = 'fixture.pref.fail'
      await service.registerPlugin(
        defineServerPlugin({
          id: pluginId,
          setup(ctx) {
            ctx.registerProvider(fixtureDemoProviderToken, { id: 'p1', label: 'Demo' })
          }
        })
      )

      const baseGet = vi.mocked(application.get).getMockImplementation()!
      let rejectPref = true
      vi.spyOn(application, 'get').mockImplementation((name) => {
        if (name === 'PreferenceService') {
          return {
            get: (key: string) => (key === 'feature.plugins.disabled_ids' ? disabledPluginIds : undefined),
            set: async (key: string, val: string[]) => {
              if (rejectPref) throw new Error('disk full')
              if (key === 'feature.plugins.disabled_ids') disabledPluginIds = val
            }
          } as any
        }
        return baseGet(name)
      })

      // Failed disable keeps plugin enabled, active, and providers registered
      await expect(service.disablePlugin(pluginId)).rejects.toThrow(/disk full/)
      expect(service.listPlugins().find((p) => p.id === pluginId)).toMatchObject({
        installState: 'installed-enabled',
        runtimeState: 'active'
      })
      expect(service.getProvider(fixtureDemoProviderToken, 'p1')).toBeDefined()

      // Allow disable to succeed, then fail re-enable
      rejectPref = false
      await service.disablePlugin(pluginId)
      expect(service.getProvider(fixtureDemoProviderToken, 'p1')).toBeUndefined()

      rejectPref = true
      await expect(service.enablePlugin(pluginId)).rejects.toThrow(/disk full/)
      expect(service.listPlugins().find((p) => p.id === pluginId)).toMatchObject({
        installState: 'installed-disabled',
        runtimeState: 'disposed'
      })
      expect(service.getProvider(fixtureDemoProviderToken, 'p1')).toBeUndefined()
    })

    it('isolates colliding plugin IDs (storage/packages), rolls back updatePlugin RPC/router failures, detaches retiring hooks, and keeps generation monotonic across uninstall', async () => {
      // Colliding plugin ID 'storage' must not touch sibling 'packages' plugin files or SQLite state.
      let ctxStorage!: ServerPluginContext
      let ctxPackages!: ServerPluginContext
      await service.registerPlugin(
        defineServerPlugin({
          id: 'storage',
          setup(ctx) {
            ctxStorage = ctx
          }
        })
      )
      await service.registerPlugin(
        defineServerPlugin({
          id: 'packages',
          setup(ctx) {
            ctxPackages = ctx
          }
        })
      )
      await ctxStorage.storage.kv.set('k', 'storage-val')
      await ctxPackages.storage.kv.set('k', 'packages-val')
      expect(ctxStorage.paths.data).not.toBe(ctxPackages.paths.data)
      await service.clearPluginData('storage')
      expect(pluginStorageService.getKv('packages', 'k')?.value).toBe('packages-val')

      // updatePlugin rollback when new router crashes, preserving old router and version.
      const rollbackContract = { ping: oc.input(z.void()).output(z.string()) }
      const osRollback = implement(rollbackContract).$context()
      const okMod = defineServerPlugin({
        id: 'fixture.update.rollback',
        version: '1.0.0',
        setup(ctx) {
          ctx.registerRpcRouter(osRollback.router({ ping: osRollback.ping.handler(async () => 'v1') }))
          ctx.hooks.tap(demoContextHook, async () => ({ id: 'hook-v1', content: 'from-v1' }))
        }
      })
      await service.registerPlugin(okMod)
      expect(
        await service.invokeRpc({ pluginId: 'fixture.update.rollback', path: ['ping'], input: undefined })
      ).toEqual({ ok: true, data: 'v1' })

      const badMod = defineServerPlugin({
        id: 'fixture.update.rollback',
        version: '2.0.0',
        setup() {
          throw new Error('v2 init boom')
        }
      })
      await expect(
        service.updatePlugin('fixture.update.rollback', {
          version: '2.0.0',
          target: { mode: 'in-process', pluginId: 'fixture.update.rollback', version: '2.0.0', module: badMod }
        })
      ).resolves.toMatchObject({
        id: 'fixture.update.rollback',
        version: '1.0.0',
        generation: 1,
        runtimeState: 'active',
        lastError: 'v2 init boom'
      })
      expect(service.listPlugins().find((p) => p.id === 'fixture.update.rollback')?.version).toBe('1.0.0')
      expect(
        await service.invokeRpc({ pluginId: 'fixture.update.rollback', path: ['ping'], input: undefined })
      ).toEqual({ ok: true, data: 'v1' })

      // Successful updatePlugin detaches retiring generation hooks immediately at update_success while in-flight RPC drains.
      let releaseHold!: () => void
      const holdGate = new Promise<void>((r) => {
        releaseHold = r
      })
      const holdContract = { hold: oc.input(z.void()).output(z.string()), who: oc.input(z.void()).output(z.string()) }
      const osHold = implement(holdContract).$context()
      await service.registerPlugin(
        defineServerPlugin({
          id: 'fixture.retire.hooks',
          version: '1.0.0',
          setup(ctx) {
            ctx.registerRpcRouter(
              osHold.router({
                hold: osHold.hold.handler(async () => {
                  await holdGate
                  return 'held-done'
                }),
                who: osHold.who.handler(async () => 'v1')
              })
            )
            ctx.hooks.tap(demoContextHook, async () => ({ id: 'retire-hook', content: 'old' }))
          }
        })
      )
      const inFlightHold = service.invokeRpc({ pluginId: 'fixture.retire.hooks', path: ['hold'], input: undefined })
      await service.updatePlugin('fixture.retire.hooks', {
        version: '2.0.0',
        target: {
          mode: 'in-process',
          pluginId: 'fixture.retire.hooks',
          version: '2.0.0',
          module: defineServerPlugin({
            id: 'fixture.retire.hooks',
            version: '2.0.0',
            setup(ctx) {
              ctx.registerRpcRouter(
                osHold.router({
                  hold: osHold.hold.handler(async () => 'v2'),
                  who: osHold.who.handler(async () => 'v2')
                })
              )
              ctx.hooks.tap(demoContextHook, async () => ({ id: 'retire-hook', content: 'new' }))
            }
          })
        }
      })
      const hookResults = await service
        .getHooks()
        .runCollector(demoContextHook, { target: 'x' }, (id, gen) => service.makeHookContext(id, gen))
      expect(hookResults.filter((r) => r.id === 'retire-hook')).toEqual([{ id: 'retire-hook', content: 'new' }])
      releaseHold()
      await expect(inFlightHold).resolves.toEqual({ ok: true, data: 'held-done' })

      // Mid-setup() disable aborts activationAbortSignal cleanly without leaking active state.
      let midSignalAborted = false
      let setupStartedResolve!: () => void
      const setupStarted = new Promise<void>((r) => {
        setupStartedResolve = r
      })
      let releaseMidSetup!: () => void
      const midSetupGate = new Promise<void>((r) => {
        releaseMidSetup = r
      })
      const regPromise = service.registerPlugin(
        defineServerPlugin({
          id: 'fixture.mid.disable',
          async setup(ctx) {
            setupStartedResolve()
            ctx.onDispose(() => {
              midSignalAborted = true
            })
            await midSetupGate
          }
        })
      )
      await setupStarted
      const disablePromise = service.disablePlugin('fixture.mid.disable')
      releaseMidSetup()
      await Promise.all([regPromise.catch(() => undefined), disablePromise])
      expect(midSignalAborted).toBe(true)
      expect(service.listPlugins().find((p) => p.id === 'fixture.mid.disable')).toMatchObject({
        installState: 'installed-disabled',
        runtimeState: 'disposed'
      })

      // Generation stays monotonic across uninstall and re-register.
      const monoMod = defineServerPlugin({ id: 'fixture.monotonic', setup() {} })
      const reg1 = await service.registerPlugin(monoMod)
      expect(reg1.generation).toBe(1)
      await service.uninstallPlugin('fixture.monotonic')
      const reg2 = await service.registerPlugin(monoMod)
      expect(reg2.generation).toBeGreaterThan(reg1.generation)
    })

    it('cancels RPC awaiting lazy sandbox activation before dispatch', async () => {
      await service._doStop()
      BaseService.resetInstances()

      let releaseLazyActivate!: () => void
      const fakeLazyHost = {
        activatePlugin: () =>
          new Promise<any>((resolve) => {
            releaseLazyActivate = () =>
              resolve({
                pluginId: 'fixture.lazy.cancel',
                generation: 1,
                hookTokenIds: [],
                hookTaps: [],
                invokeRpc: async () => ({ ok: true, data: 'should-not-run' }),
                invokeRpcStream: async () => undefined,
                invokeHook: async () => ({ ok: true, data: undefined }),
                deactivate: async () => undefined
              })
          }),
        deactivatePlugin: async () => undefined,
        setPluginPolicy: () => undefined,
        removePluginPolicy: () => undefined,
        clearPluginRuntimeData: () => undefined,
        setLifecycleBridge: () => undefined,
        invokePluginRpc: async () => ({ ok: true, data: 'should-not-run' }),
        getSandboxStatus: () => ({ bucket1Running: false, bucket1WorkerCount: 0, dedicatedCount: 0 }),
        registerNetworkBroker: () => undefined
      }
      const lazyService = new PluginRegistryService({ hostService: fakeLazyHost as any })
      await lazyService.registerSandboxedPlugin({
        id: 'fixture.lazy.cancel',
        lazy: true,
        entryPath: 'index.mjs'
      })
      const callPromise = lazyService.invokeRpc({
        pluginId: 'fixture.lazy.cancel',
        path: ['ping'],
        input: {},
        callId: 'lazy-cancel-1'
      })
      await new Promise((r) => setTimeout(r, 15))
      expect(lazyService.cancelRpc('lazy-cancel-1')).toBe(true)
      await expect(callPromise).resolves.toMatchObject({
        ok: false,
        error: { code: PluginErrorCode.CANCELLED }
      })
      releaseLazyActivate?.()
      await lazyService._doStop()
    })

    it('completes overlapping clearPluginData teardown and enablePlugin without deadlocking and routes updating RPCs to previous active generation', async () => {
      await service._doStop()
      BaseService.resetInstances()

      let releaseDeactivate!: () => void
      const deactivateStarted = new Promise<void>((resolveStarted) => {
        releaseDeactivate = resolveStarted
      })
      let allowDeactivateFinish!: () => void
      const deactivateGate = new Promise<void>((resolveGate) => {
        allowDeactivateFinish = resolveGate
      })

      let allowSetupV2Finish!: () => void
      let setupV2StartedResolve!: () => void
      const setupV2Started = new Promise<void>((r) => {
        setupV2StartedResolve = r
      })
      const setupV2Gate = new Promise<void>((r) => {
        allowSetupV2Finish = r
      })

      let activeGen = 0
      const raceHost = {
        activatePlugin: async (target: any, generation: number) => {
          activeGen = generation
          if (target.version === '2.0.0') {
            setupV2StartedResolve()
            await setupV2Gate
          }
          return {
            hookTokenIds: [],
            hookTaps: []
          }
        },
        deactivatePlugin: async () => {
          releaseDeactivate()
          await deactivateGate
        },
        invokeRpc: async ({ generation }: { generation: number }) => ({
          ok: true,
          data: { servedByGeneration: generation, version: activeGen === generation ? 'current' : 'previous' }
        }),
        setPluginPolicy: () => undefined,
        removePluginPolicy: () => undefined,
        clearPluginRuntimeData: () => undefined,
        purgePluginData: () => undefined,
        capabilityRouter: { abortGeneration: () => undefined, clearCaches: () => undefined },
        setLifecycleBridge: () => undefined,
        getSandboxStatus: () => ({ bucket1Running: true, bucket1WorkerCount: 1, dedicatedCount: 0 }),
        reclaimIdleWorkers: async () => ({ stoppedBucket1: false }),
        registerNetworkBroker: () => undefined
      }

      const raceService = new PluginRegistryService({ hostService: raceHost as any })
      await raceService.registerSandboxedPlugin({
        id: 'fixture.race',
        version: '1.0.0',
        entryPath: 'index.mjs',
        lazy: false
      })

      // Part A (inv_fa5ad4339c5dac9e#f1): Overlapping clearPluginData teardown + enablePlugin
      const clearPromise = raceService.clearPluginData('fixture.race')
      await deactivateStarted
      const enablePromise = raceService.enablePlugin('fixture.race')
      allowDeactivateFinish()
      await expect(Promise.all([clearPromise, enablePromise])).resolves.toBeDefined()
      expect(raceService.getPlugin('fixture.race')).toMatchObject({
        installState: 'installed-enabled',
        runtimeState: 'active'
      })

      // Part B (inv_f948e62d514b080e#f1): RPC during suspended updatePlugin replacement routes to previous active handle
      const updatePromise = raceService.updatePlugin('fixture.race', { version: '2.0.0' })
      await setupV2Started
      expect(raceService.getPlugin('fixture.race')?.installState).toBe('updating')

      const duringUpdate = await raceService.invokeRpc({
        pluginId: 'fixture.race',
        path: ['ping'],
        input: {}
      })
      expect(duringUpdate).toEqual({
        ok: true,
        data: expect.objectContaining({ servedByGeneration: expect.any(Number) })
      })

      allowSetupV2Finish()
      const updated = await updatePromise
      expect(updated.version).toBe('2.0.0')
      expect(updated.installState).toBe('installed-enabled')
      expect(updated.runtimeState).toBe('active')

      const afterUpdate = await raceService.invokeRpc({
        pluginId: 'fixture.race',
        path: ['ping'],
        input: {}
      })
      expect(afterUpdate).toEqual({
        ok: true,
        data: { servedByGeneration: updated.generation, version: 'current' }
      })

      await raceService._doStop()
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

      await service.disablePlugin('plugin.alpha')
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

    it('narrows an in-flight activating generation policy on revokeImmediate update and keeps it enforced after setup resolves', async () => {
      await service._doStop()
      BaseService.resetInstances()
      const policiesByGen = new Map<string, any>()
      let defaultPolicy: any = { capabilityGrants: [], networkGrants: [] }
      const abortGenSpy = vi.fn()
      let signalSetupStarted!: () => void
      const setupStarted = new Promise<void>((r) => {
        signalSetupStarted = r
      })
      let releaseSetup!: () => void
      const setupGate = new Promise<void>((r) => {
        releaseSetup = r
      })

      const f4Host = {
        activatePlugin: async (target: any, generation: number) => {
          if (target.policy) {
            policiesByGen.set(`${target.pluginId}:${generation}`, target.policy)
          }
          signalSetupStarted()
          await setupGate
          return { hookTokenIds: [], hookTaps: [] }
        },
        deactivatePlugin: async () => undefined,
        invokeRpc: async ({ pluginId, generation }: { pluginId: string; generation: number }) => {
          const policy = policiesByGen.get(`${pluginId}:${generation}`) ?? defaultPolicy
          return { ok: true, data: { grants: [...policy.capabilityGrants] } }
        },
        setPluginPolicy: (pluginId: string, policy: any, generation?: number) => {
          if (generation !== undefined) policiesByGen.set(`${pluginId}:${generation}`, policy)
          else defaultPolicy = policy
        },
        getPluginPolicy: (pluginId: string, generation?: number) => {
          if (generation !== undefined && policiesByGen.has(`${pluginId}:${generation}`)) {
            return policiesByGen.get(`${pluginId}:${generation}`)
          }
          return defaultPolicy
        },
        removePluginPolicy: (pluginId: string, generation?: number) => {
          if (generation !== undefined) policiesByGen.delete(`${pluginId}:${generation}`)
        },
        clearPluginRuntimeData: () => undefined,
        purgePluginData: () => undefined,
        capabilityRouter: { abortGeneration: abortGenSpy, clearCaches: () => undefined },
        setLifecycleBridge: () => undefined,
        getSandboxStatus: () => ({ bucket1Running: true, bucket1WorkerCount: 1, dedicatedCount: 0 }),
        reclaimIdleWorkers: async () => ({ stoppedBucket1: false }),
        registerNetworkBroker: () => undefined
      }

      const f4Service = new PluginRegistryService({ hostService: f4Host as any })
      await f4Service.registerSandboxedPlugin({
        id: 'fixture.f4',
        version: '1.0.0',
        entryPath: 'index.mjs',
        lazy: true,
        policy: {
          capabilityGrants: ['cap.cache.get', 'cap.cache.set'],
          networkGrants: [{ kind: 'manifest-host', host: 'api.example.com' }]
        }
      })

      const callDuringSetup = f4Service.invokeRpc({ pluginId: 'fixture.f4', path: ['ping'], input: {} })
      await setupStarted
      expect(f4Service.getPlugin('fixture.f4')?.runtimeState).toBe('activating')
      const activeGen = f4Service.getPlugin('fixture.f4')!.generation

      await f4Service.updatePlugin('fixture.f4', {
        revokeImmediate: true,
        policy: {
          capabilityGrants: ['cap.cache.get'],
          networkGrants: []
        }
      })

      // During suspended setup: activating generation already narrowed and abortGeneration called.
      expect(abortGenSpy).toHaveBeenCalledWith('fixture.f4', activeGen)
      expect([...f4Host.getPluginPolicy('fixture.f4', activeGen).capabilityGrants]).toEqual(['cap.cache.get'])
      expect(f4Host.getPluginPolicy('fixture.f4', activeGen).networkGrants).toEqual([])

      releaseSetup()
      await expect(callDuringSetup).resolves.toEqual({ ok: true, data: { grants: ['cap.cache.get'] } })
      expect(f4Service.getPlugin('fixture.f4')?.runtimeState).toBe('active')
      expect([...f4Host.getPluginPolicy('fixture.f4', activeGen).capabilityGrants]).toEqual(['cap.cache.get'])
      await f4Service._doStop()
    })

    it('intersects active generation policy on mixed-grant revokeImmediate upgrade and preserves narrowing if replacement setup fails', async () => {
      await service._doStop()
      BaseService.resetInstances()
      const policiesByGen = new Map<string, any>()
      let defaultPolicy: any = { capabilityGrants: [], networkGrants: [] }
      const failVersion: string | null = '2.0.0'
      const abortGenSpy = vi.fn()

      const f5Host = {
        activatePlugin: async (target: any, generation: number) => {
          if (target.policy) {
            policiesByGen.set(`${target.pluginId}:${generation}`, target.policy)
          }
          if (target.version === failVersion) {
            throw new Error('v2 setup exploded')
          }
          return { hookTokenIds: [], hookTaps: [] }
        },
        deactivatePlugin: async () => undefined,
        invokeRpc: async ({ pluginId, generation }: { pluginId: string; generation: number }) => {
          const policy = policiesByGen.get(`${pluginId}:${generation}`) ?? defaultPolicy
          return {
            ok: true,
            data: {
              grants: [...policy.capabilityGrants],
              hosts: policy.networkGrants.map((g: any) => g.host)
            }
          }
        },
        setPluginPolicy: (pluginId: string, policy: any, generation?: number) => {
          if (generation !== undefined) policiesByGen.set(`${pluginId}:${generation}`, policy)
          else defaultPolicy = policy
        },
        getPluginPolicy: (pluginId: string, generation?: number) => {
          if (generation !== undefined && policiesByGen.has(`${pluginId}:${generation}`)) {
            return policiesByGen.get(`${pluginId}:${generation}`)
          }
          return defaultPolicy
        },
        removePluginPolicy: (pluginId: string, generation?: number) => {
          if (generation !== undefined) policiesByGen.delete(`${pluginId}:${generation}`)
        },
        clearPluginRuntimeData: () => undefined,
        purgePluginData: () => undefined,
        capabilityRouter: { abortGeneration: abortGenSpy, clearCaches: () => undefined },
        setLifecycleBridge: () => undefined,
        getSandboxStatus: () => ({ bucket1Running: true, bucket1WorkerCount: 1, dedicatedCount: 0 }),
        reclaimIdleWorkers: async () => ({ stoppedBucket1: false }),
        registerNetworkBroker: () => undefined
      }

      const f5Service = new PluginRegistryService({ hostService: f5Host as any })
      await f5Service.registerSandboxedPlugin({
        id: 'fixture.f5',
        version: '1.0.0',
        entryPath: 'index.mjs',
        lazy: false,
        policy: {
          capabilityGrants: ['cap.cache.get', 'cap.cache.set'],
          networkGrants: [{ kind: 'manifest-host', host: 'api.old.com' }]
        }
      })
      const gen1 = f5Service.getPlugin('fixture.f5')!.generation

      await expect(
        f5Service.updatePlugin('fixture.f5', {
          version: '2.0.0',
          revokeImmediate: true,
          throwOnFailure: true,
          policy: {
            capabilityGrants: ['cap.cache.get', 'cap.storage.kv.set'],
            networkGrants: [{ kind: 'manifest-host', host: 'api.new.com' }]
          }
        })
      ).rejects.toThrow('v2 setup exploded')

      // Old active worker gets ONLY the intersection (never unactivated cap.storage.kv.set or api.new.com,
      // and never retains revoked cap.cache.set or api.old.com).
      expect(abortGenSpy).toHaveBeenCalledWith('fixture.f5', gen1)
      expect(await f5Service.invokeRpc({ pluginId: 'fixture.f5', path: ['ping'], input: {} })).toEqual({
        ok: true,
        data: { grants: ['cap.cache.get'], hosts: [] }
      })

      // Even after disable + re-enable reactivating the surviving v1 target, revoked permissions stay gone.
      await f5Service.disablePlugin('fixture.f5', { persistPreference: false })
      await f5Service.enablePlugin('fixture.f5', { persistPreference: false })
      expect(await f5Service.invokeRpc({ pluginId: 'fixture.f5', path: ['ping'], input: {} })).toEqual({
        ok: true,
        data: { grants: ['cap.cache.get'], hosts: [] }
      })
      await f5Service._doStop()
    })

    it('reconciles same-revision additions and immediate revocations during suspended setup without cross-revision expansion', async () => {
      await service._doStop()
      BaseService.resetInstances()
      const policiesByGen = new Map<string, any>()
      let defaultPolicy: any = { capabilityGrants: [], networkGrants: [] }
      const abortGenSpy = vi.fn()
      let signalSetupStarted!: () => void
      const setupStarted = new Promise<void>((r) => {
        signalSetupStarted = r
      })
      let releaseSetup!: () => void
      const setupGate = new Promise<void>((r) => {
        releaseSetup = r
      })
      const deactivatedGens: number[] = []

      const r4Host = {
        activatePlugin: async (target: any, generation: number) => {
          if (target.policy) {
            policiesByGen.set(`${target.pluginId}:${generation}`, target.policy)
          }
          if (target.version === '1.0.0') {
            signalSetupStarted()
            await setupGate
          }
          return { hookTokenIds: [], hookTaps: [] }
        },
        deactivatePlugin: async (_pluginId: string, generation: number) => {
          deactivatedGens.push(generation)
        },
        invokeRpc: async ({ pluginId, generation }: { pluginId: string; generation: number }) => {
          const policy = policiesByGen.get(`${pluginId}:${generation}`) ?? defaultPolicy
          return {
            ok: true,
            data: {
              grants: [...policy.capabilityGrants],
              hosts: policy.networkGrants.map((g: any) => g.host)
            }
          }
        },
        setPluginPolicy: (pluginId: string, policy: any, generation?: number) => {
          if (generation !== undefined) policiesByGen.set(`${pluginId}:${generation}`, policy)
          else defaultPolicy = policy
        },
        getPluginPolicy: (pluginId: string, generation?: number) => {
          if (generation !== undefined && policiesByGen.has(`${pluginId}:${generation}`)) {
            return policiesByGen.get(`${pluginId}:${generation}`)
          }
          return defaultPolicy
        },
        removePluginPolicy: (pluginId: string, generation?: number) => {
          if (generation !== undefined) policiesByGen.delete(`${pluginId}:${generation}`)
        },
        clearPluginRuntimeData: () => undefined,
        purgePluginData: () => undefined,
        capabilityRouter: { abortGeneration: abortGenSpy, clearCaches: () => undefined },
        setLifecycleBridge: () => undefined,
        getSandboxStatus: () => ({ bucket1Running: true, bucket1WorkerCount: 1, dedicatedCount: 0 }),
        reclaimIdleWorkers: async () => ({ stoppedBucket1: false }),
        registerNetworkBroker: () => undefined
      }

      const r4Service = new PluginRegistryService({ hostService: r4Host as any })
      await r4Service.registerSandboxedPlugin({
        id: 'fixture.r4',
        version: '1.0.0',
        entryPath: 'index.mjs',
        lazy: true,
        policy: {
          capabilityGrants: ['cap.cache.get'],
          networkGrants: [{ kind: 'manifest-host', host: 'api.v1.com' }]
        }
      })

      const callDuringSetup = r4Service.invokeRpc({ pluginId: 'fixture.r4', path: ['ping'], input: {} })
      await setupStarted
      const gen1 = r4Service.getPlugin('fixture.r4')!.generation

      // 1. Same-revision grant approval during suspended setup takes effect on gen 1 immediately and after setup finishes.
      await r4Service.updatePlugin('fixture.r4', {
        policy: {
          capabilityGrants: ['cap.cache.get', 'cap.cache.set'],
          networkGrants: [
            { kind: 'manifest-host', host: 'api.v1.com' },
            { kind: 'manifest-host', host: 'api.added.com' }
          ]
        }
      })
      expect([...r4Host.getPluginPolicy('fixture.r4', gen1).capabilityGrants]).toEqual([
        'cap.cache.get',
        'cap.cache.set'
      ])
      expect(r4Host.getPluginPolicy('fixture.r4', gen1).networkGrants.map((g: any) => g.host)).toEqual([
        'api.v1.com',
        'api.added.com'
      ])

      // 2. Immediate revocation on same revision aborts traffic on gen 1 while allowing setup to complete.
      await r4Service.updatePlugin('fixture.r4', {
        revokeImmediate: true,
        policy: {
          capabilityGrants: ['cap.cache.get'],
          networkGrants: [{ kind: 'manifest-host', host: 'api.added.com' }]
        }
      })
      expect(abortGenSpy).toHaveBeenCalledWith('fixture.r4', gen1)

      releaseSetup()
      await expect(callDuringSetup).resolves.toEqual({
        ok: true,
        data: { grants: ['cap.cache.get'], hosts: ['api.added.com'] }
      })
      expect([...r4Host.getPluginPolicy('fixture.r4', gen1).capabilityGrants]).toEqual(['cap.cache.get'])

      // 3. Cross-revision update during a subsequent suspended activation must NEVER expand gen 2 to v2 grants.
      await r4Service.disablePlugin('fixture.r4', { persistPreference: false })
      await r4Service.enablePlugin('fixture.r4', { persistPreference: false, activate: false })
      let signalV1SecondStarted!: () => void
      const v1SecondStarted = new Promise<void>((r) => {
        signalV1SecondStarted = r
      })
      let releaseV1Second!: () => void
      const v1SecondGate = new Promise<void>((r) => {
        releaseV1Second = r
      })
      let failV2 = false
      r4Host.activatePlugin = async (target: any, generation: number) => {
        if (target.policy) {
          policiesByGen.set(`${target.pluginId}:${generation}`, target.policy)
        }
        if (target.version === '1.0.0') {
          signalV1SecondStarted()
          await v1SecondGate
        } else if (failV2) {
          throw new Error('v2 replacement failed')
        }
        return { hookTokenIds: [], hookTaps: [] }
      }

      const secondCall = r4Service.invokeRpc({ pluginId: 'fixture.r4', path: ['ping'], input: {} })
      await v1SecondStarted
      const gen2 = r4Service.getPlugin('fixture.r4')!.generation

      failV2 = true
      await expect(
        r4Service.updatePlugin('fixture.r4', {
          version: '2.0.0',
          throwOnFailure: true,
          policy: {
            capabilityGrants: ['cap.cache.get', 'cap.storage.kv.set'],
            networkGrants: [
              { kind: 'manifest-host', host: 'api.added.com' },
              { kind: 'manifest-host', host: 'api.v2.com' }
            ]
          }
        })
      ).rejects.toThrow('v2 replacement failed')

      // Gen 2 (v1) never received v2's unactivated `cap.storage.kv.set` or `api.v2.com`.
      expect([...r4Host.getPluginPolicy('fixture.r4', gen2).capabilityGrants]).toEqual(['cap.cache.get'])
      expect(r4Host.getPluginPolicy('fixture.r4', gen2).networkGrants.map((g: any) => g.host)).toEqual([
        'api.added.com'
      ])

      // Releasing stale v1 activation later disposes its stale handle without publishing v1 over dormant rollback,
      // and a subsequent RPC cleanly activates intact v1!
      releaseV1Second()
      await expect(secondCall).resolves.toMatchObject({ ok: false })
      expect(deactivatedGens).toContain(gen2)
      expect(r4Service.getPlugin('fixture.r4')?.version).toBe('1.0.0')
      await r4Service._doStop()
    })

    it('rolls back broken v2 replacement during suspended v1 activation and disposes late stale v1 handle', async () => {
      await service._doStop()
      BaseService.resetInstances()
      let signalV1Started!: () => void
      const v1Started = new Promise<void>((r) => {
        signalV1Started = r
      })
      let releaseV1!: () => void
      const v1Gate = new Promise<void>((r) => {
        releaseV1 = r
      })
      const disposedGens: number[] = []
      const activatedVersions: string[] = []
      let blockV1 = true

      const r3Host = {
        activatePlugin: async (target: any) => {
          activatedVersions.push(target.version)
          if (target.version === '1.0.0' && blockV1) {
            signalV1Started()
            await v1Gate
          }
          if (target.version === '2.0.0') {
            throw new Error('broken v2 during suspended setup')
          }
          return { hookTokenIds: [], hookTaps: [] }
        },
        deactivatePlugin: async (_pluginId: string, generation: number) => {
          disposedGens.push(generation)
        },
        invokeRpc: async ({ generation }: { generation: number }) => ({ ok: true, data: { generation } }),
        setPluginPolicy: () => undefined,
        getPluginPolicy: () => ({ capabilityGrants: [], networkGrants: [] }),
        removePluginPolicy: () => undefined,
        clearPluginRuntimeData: () => undefined,
        purgePluginData: () => undefined,
        capabilityRouter: { abortGeneration: () => undefined, clearCaches: () => undefined },
        setLifecycleBridge: () => undefined,
        getSandboxStatus: () => ({ bucket1Running: true, bucket1WorkerCount: 1, dedicatedCount: 0 }),
        reclaimIdleWorkers: async () => ({ stoppedBucket1: false }),
        registerNetworkBroker: () => undefined
      }

      const r3Service = new PluginRegistryService({ hostService: r3Host as any })
      await r3Service.registerSandboxedPlugin({
        id: 'fixture.r3',
        version: '1.0.0',
        entryPath: 'v1.mjs',
        lazy: true
      })

      const firstCall = r3Service.invokeRpc({ pluginId: 'fixture.r3', path: ['ping'], input: {} })
      await v1Started
      const staleV1Gen = r3Service.getPlugin('fixture.r3')!.generation

      await expect(
        r3Service.updatePlugin('fixture.r3', {
          version: '2.0.0',
          throwOnFailure: true,
          target: {
            mode: 'sandbox-bucket-1',
            pluginId: 'fixture.r3',
            version: '2.0.0',
            entryPath: 'v2.mjs'
          }
        })
      ).rejects.toThrow('broken v2 during suspended setup')

      expect(r3Service.getPlugin('fixture.r3')?.runtimeState).toBe('dormant')
      expect(r3Service.getPlugin('fixture.r3')?.version).toBe('1.0.0')

      // Late v1 completion must be disposed cleanly rather than corrupting lifecycle state.
      releaseV1()
      await expect(firstCall).resolves.toMatchObject({ ok: false })
      expect(disposedGens).toContain(staleV1Gen)

      // Subsequent RPC recovers v1 cleanly without needing manual retry.
      blockV1 = false
      const recovered = await r3Service.invokeRpc({ pluginId: 'fixture.r3', path: ['ping'], input: {} })
      expect(recovered.ok).toBe(true)
      expect(r3Service.getPlugin('fixture.r3')?.version).toBe('1.0.0')
      expect(activatedVersions).toEqual(['1.0.0', '2.0.0', '1.0.0'])
      await r3Service._doStop()
    })

    it('protects newly activating plugin via pending-call reservation when maxActiveSandboxedPlugins is exceeded', async () => {
      await service._doStop()
      BaseService.resetInstances()

      let releaseCallA!: () => void
      const callAGate = new Promise<void>((r) => {
        releaseCallA = r
      })
      let signalCallAEntered!: () => void
      const callAEntered = new Promise<void>((r) => {
        signalCallAEntered = r
      })
      let releaseActivateB!: () => void
      const activateBGate = new Promise<void>((r) => {
        releaseActivateB = r
      })
      let signalActivateBEntered!: () => void
      const activateBEntered = new Promise<void>((r) => {
        signalActivateBEntered = r
      })
      const deactivated: string[] = []

      const capHost = {
        activatePlugin: async (target: any) => {
          if (target.pluginId === 'fixture.b') {
            signalActivateBEntered()
            await activateBGate
          }
          return { hookTokenIds: [], hookTaps: [] }
        },
        deactivatePlugin: async (pluginId: string) => {
          deactivated.push(pluginId)
        },
        invokeRpc: async ({ pluginId }: { pluginId: string }) => {
          if (pluginId === 'fixture.a') {
            signalCallAEntered()
            await callAGate
          }
          return { ok: true, data: pluginId }
        },
        setPluginPolicy: () => undefined,
        getPluginPolicy: () => ({ capabilityGrants: [], networkGrants: [] }),
        removePluginPolicy: () => undefined,
        clearPluginRuntimeData: () => undefined,
        purgePluginData: () => undefined,
        capabilityRouter: { abortGeneration: () => undefined, clearCaches: () => undefined },
        setLifecycleBridge: () => undefined,
        getSandboxStatus: () => ({ bucket1Running: true, bucket1WorkerCount: 1, dedicatedCount: 0 }),
        reclaimIdleWorkers: async () => ({ stoppedBucket1: false }),
        registerNetworkBroker: () => undefined
      }

      const capService = new PluginRegistryService({
        hostService: capHost as any,
        maxActiveSandboxedPlugins: 1,
        idleTimeoutMs: 60_000
      })
      await capService.registerSandboxedPlugin({ id: 'fixture.a', version: '1.0.0', entryPath: 'a.mjs', lazy: true })
      await capService.registerSandboxedPlugin({ id: 'fixture.b', version: '1.0.0', entryPath: 'b.mjs', lazy: true })

      // Plugin A becomes active and busy.
      const callA = capService.invokeRpc({ pluginId: 'fixture.a', path: ['work'], input: {} })
      await callAEntered

      // Plugin B begins activating for an incoming RPC while A is busy; before B's activation completes,
      // an intermediate reclaim tick runs and finishes after B becomes active but before B dispatches.
      const callB = capService.invokeRpc({ pluginId: 'fixture.b', path: ['work'], input: {} })
      await activateBEntered
      releaseActivateB()
      await Promise.resolve()

      const reclaimResult = await capService.reclaimIdlePlugins(Date.now())
      expect(reclaimResult.reclaimedPlugins).not.toContain('fixture.b')
      expect(deactivated).not.toContain('fixture.b')

      expect(await callB).toEqual({ ok: true, data: 'fixture.b' })
      releaseCallA()
      expect(await callA).toEqual({ ok: true, data: 'fixture.a' })
      await capService._doStop()
    })

    it('refreshes lastActiveAt on regular hook invocations to prevent premature idle reclamation', async () => {
      await service._doStop()
      BaseService.resetInstances()

      const hookToken = defineCollectorHook<Record<string, never>, string>('fixture.keepalive.hook')
      const fakeNow = { value: 1000 }
      const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow.value)

      const hookHost = {
        activatePlugin: async () => ({
          hookTokenIds: [hookToken.id],
          hookTaps: [{ tokenId: hookToken.id, tapId: 'tap-1' }]
        }),
        deactivatePlugin: async () => undefined,
        invokeRpc: async () => ({ ok: true, data: 'pong' }),
        invokeHook: async ({ generation }: { generation: number }) => ({ ok: true, data: `alive-gen-${generation}` }),
        setPluginPolicy: () => undefined,
        getPluginPolicy: () => ({ capabilityGrants: [], networkGrants: [] }),
        removePluginPolicy: () => undefined,
        clearPluginRuntimeData: () => undefined,
        purgePluginData: () => undefined,
        capabilityRouter: { abortGeneration: () => undefined, clearCaches: () => undefined },
        setLifecycleBridge: () => undefined,
        getSandboxStatus: () => ({ bucket1Running: true, bucket1WorkerCount: 1, dedicatedCount: 0 }),
        reclaimIdleWorkers: async () => ({ stoppedBucket1: false }),
        registerNetworkBroker: () => undefined
      }

      const hookService = new PluginRegistryService({
        hostService: hookHost as any,
        idleTimeoutMs: 500
      })
      try {
        await hookService.registerSandboxedPlugin({
          id: 'fixture.hooked',
          version: '1.0.0',
          entryPath: 'h.mjs',
          lazy: false
        })

        // Advance near idle timeout, fire hook (no RPC), then check reclamation at +200ms (past initial idle).
        fakeNow.value = 1400
        const results = await hookService
          .getHooks()
          .runCollector(hookToken, {}, (id, gen, signal) => hookService.makeHookContext(id, gen, signal))
        expect(results).toEqual(['alive-gen-1'])

        fakeNow.value = 1600
        const firstReclaim = await hookService.reclaimIdlePlugins(fakeNow.value)
        expect(firstReclaim.reclaimedPlugins).not.toContain('fixture.hooked')
        expect(hookService.getPlugin('fixture.hooked')?.runtimeState).toBe('active')

        // Once 500ms elapses with neither hook nor RPC activity, reclamation succeeds.
        fakeNow.value = 2000
        const secondReclaim = await hookService.reclaimIdlePlugins(fakeNow.value)
        expect(secondReclaim.reclaimedPlugins).toContain('fixture.hooked')
        expect(hookService.getPlugin('fixture.hooked')?.runtimeState).toBe('dormant')
      } finally {
        dateSpy.mockRestore()
        await hookService._doStop()
      }
    })
  })
})
