import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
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
import { appStateTable } from '@data/db/schemas/appState'
import { pluginKvTable } from '@data/db/schemas/pluginStorage'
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
    const dbh = setupTestDatabase()

    describe('legacy plugin settings', () => {
      const pluginId = 'fixture.legacy'
      const adjacentId = 'fixture.legacy.extra'
      const markerKey = 'plugin-storage:legacy-settings:fixture.legacy'
      const revisionKey = 'plugin-storage:kv-revision-seq'
      const settings = [{ key: 'label.custom', value: false }]
      const stateRow = (key: string) => dbh.db.select().from(appStateTable).where(eq(appStateTable.key, key)).get()
      const kvRows = () => dbh.db.select().from(pluginKvTable).orderBy(pluginKvTable.pluginId, pluginKvTable.key).all()

      async function importLegacy(entries: { key: string; value: unknown }[] = settings) {
        const input = pluginRequestSchemas['plugin.settings.import_legacy'].input.parse({ pluginId, entries })
        await pluginHandlers['plugin.settings.import_legacy'](input, {} as never)
      }

      async function clearData() {
        await service.registerPlugin(defineServerPlugin({ id: pluginId }), { enabled: false })
        const manager = new PluginManagerService()
        const baseGet = vi.mocked(application.get).getMockImplementation()!
        vi.mocked(application.get).mockImplementation((name) => {
          if (name === 'PluginRegistryService') return service
          if (name === 'PluginManagerService') return manager
          return baseGet(name)
        })
        await pluginHandlers['plugin.clear_data']({ pluginId }, {} as never)
      }

      it('adds only missing settings and leaves existing values, revisions and timestamps intact on replay', async ({
        onTestFinished
      }) => {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
        onTestFinished(() => clock.mockRestore())
        service.setPluginSetting(pluginId, 'equal', 'same')
        service.setPluginSetting(pluginId, 'conflict', 0)
        service.setPluginSetting(adjacentId, 'label.custom', 'adjacent')
        pluginStorageService.setKv(pluginId, 'cursor', { page: 2 })
        const before = kvRows()
        const revisionBefore = stateRow(revisionKey)!

        const entries = [...settings, { key: 'equal', value: 'same' }, { key: 'conflict', value: 'legacy' }]
        clock.mockReturnValue(2000)
        await importLegacy(entries)

        const rows = kvRows()
        expect(rows.filter((row) => row.pluginId !== pluginId || row.key !== 'settings.label.custom')).toEqual(before)
        expect(rows.filter((row) => row.pluginId === pluginId && row.key === 'settings.label.custom')).toEqual([
          {
            pluginId,
            key: 'settings.label.custom',
            valueJson: 'false',
            revision: Number(revisionBefore.value) + 1,
            createdAt: 2000,
            updatedAt: 2000
          }
        ])
        expect(service.getPluginSettings(pluginId)).toEqual({ 'label.custom': false, equal: 'same', conflict: 0 })
        expect(service.getPluginSettings(adjacentId)).toEqual({ 'label.custom': 'adjacent' })
        const revision = stateRow(revisionKey)
        expect(Number(revision?.value)).toBe(Number(revisionBefore.value) + 1)
        const marker = stateRow(markerKey)
        expect(marker).toMatchObject({ value: true, createdAt: 2000, updatedAt: 2000 })

        clock.mockReturnValue(3000)
        await importLegacy(entries)
        expect(kvRows()).toEqual(rows)
        expect(stateRow(revisionKey)).toEqual(revision)
        expect(stateRow(markerKey)).toEqual(marker)
      })

      it('keeps cleared settings empty when a stale import is replayed', async ({ onTestFinished }) => {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
        onTestFinished(() => clock.mockRestore())
        service.setPluginSetting(adjacentId, 'label.custom', 'adjacent')
        const adjacentRows = kvRows()
        await importLegacy()
        expect(service.getPluginSettings(pluginId)).toEqual({ 'label.custom': false })
        const marker = stateRow(markerKey)
        const revision = stateRow(revisionKey)

        clock.mockReturnValue(2000)
        await clearData()
        await importLegacy()

        expect(service.getPluginSettings(pluginId)).toEqual({})
        expect(kvRows()).toEqual(adjacentRows)
        expect(stateRow(revisionKey)).toEqual(revision)
        expect(stateRow(markerKey)).toEqual(marker)
      })

      it('records completion when cleared before the first import', async () => {
        await clearData()
        expect(stateRow(markerKey)).toMatchObject({ value: true })
        await importLegacy()
        expect(kvRows()).toEqual([])
        expect(stateRow(revisionKey)).toBeUndefined()
      })

      it('records completion when all submitted keys already exist', async () => {
        service.setPluginSetting(pluginId, 'label.custom', null)
        const rows = kvRows()
        const revision = stateRow(revisionKey)
        await importLegacy()
        expect(kvRows()).toEqual(rows)
        expect(stateRow(revisionKey)).toEqual(revision)
        expect(stateRow(markerKey)).toMatchObject({ value: true })
      })

      it('skips values exceeding the existing UTF-8 size or JSON depth limits and completes the import', async () => {
        const tooDeep = Array.from({ length: 65 }).reduce<unknown>((value) => [value], null)
        await importLegacy([
          { key: 'oversize', value: 'é'.repeat(128 * 1024) },
          { key: 'tooDeep', value: tooDeep },
          ...settings
        ])
        expect(service.getPluginSettings(pluginId)).toEqual({ 'label.custom': false })
        expect(stateRow(markerKey)).toMatchObject({ value: true })
      })

      it('rolls back both the imported rows and the revision counter if the marker write fails', async () => {
        dbh.sqlite.exec(`
          CREATE TEMP TRIGGER reject_legacy_marker BEFORE INSERT ON app_state
          WHEN NEW.key = '${markerKey}'
          BEGIN SELECT RAISE(ABORT, 'fixture marker write failed'); END;
        `)
        try {
          await expect(importLegacy()).rejects.toThrow('fixture marker write failed')
          expect(kvRows()).toEqual([])
          expect(stateRow(revisionKey)).toBeUndefined()
          expect(stateRow(markerKey)).toBeUndefined()
        } finally {
          dbh.sqlite.exec('DROP TRIGGER reject_legacy_marker')
        }
        await importLegacy()
        expect(service.getPluginSettings(pluginId)).toEqual({ 'label.custom': false })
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
  })
})
