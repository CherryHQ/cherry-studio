import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { application } from '@application'
import { PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { type CallContext, defineServerPlugin, implement, oc } from '@cherrystudio/plugin-sdk/server'
import { agentContextProviderHook } from '@cherrystudio/plugin-sdk/server/agent'
import type { VcsProvider } from '@cherrystudio/plugin-sdk/server/vcs'
import { BaseService } from '@main/core/lifecycle'

import { PluginRegistryService } from '../PluginRegistryService'

const pingContract = {
  ping: oc.input(z.object({ value: z.string() })).output(z.object({ reply: z.string() })),
  waitForever: oc.input(z.void())
}

describe('PluginRegistryService', () => {
  let service: PluginRegistryService
  let persistStore: Record<string, Record<string, { value: unknown; expiresAt?: number }>>
  let broadcastSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    BaseService.resetInstances()
    persistStore = {}
    broadcastSpy = vi.fn()
    vi.spyOn(application, 'getOptional').mockImplementation((name: string) => {
      if (name === 'CacheService') {
        return {
          getPersist: (key: string) => (key === 'plugin.persist_cache' ? persistStore : undefined),
          setPersist: (key: string, val: typeof persistStore) => {
            if (key === 'plugin.persist_cache') persistStore = val
          }
        } as any
      }
      if (name === 'IpcApiService') {
        return { broadcast: broadcastSpy } as any
      }
      return undefined
    })
    service = new PluginRegistryService()
  })

  it('activates, routes oRPC + hooks + providers, disables with generation fencing, preserves persist cache on disable, and clears cache explicitly', async () => {
    let capturedCtx!: Parameters<Parameters<typeof defineServerPlugin>[0]['setup']>[0]
    let abortedInFlight = false
    let resolveEntered!: () => void
    const enteredInFlight = new Promise<void>((resolve) => {
      resolveEntered = resolve
    })
    const onDisposeSpy = vi.fn()

    const plugin = defineServerPlugin({
      id: 'builtin.git',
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
        ctx.hooks.tap(agentContextProviderHook, async (input) => ({
          id: 'git.status',
          content: `repo:${input.workspacePath}`
        }))
        ctx.registerProvider('vcs', { id: 'builtin.git', label: 'Git' } as unknown as VcsProvider)
        ctx.onDispose(onDisposeSpy)
      }
    })

    const summary = await service.registerPlugin(plugin, { builtin: true })
    expect(summary).toMatchObject({
      id: 'builtin.git',
      builtin: true,
      installState: 'installed-enabled',
      runtimeState: 'active',
      generation: 1
    })

    // oRPC, hooks, providers, and cache work while active
    expect(await service.invokeRpc({ pluginId: 'builtin.git', path: ['ping'], input: { value: 'hi' } })).toEqual({
      ok: true,
      data: { reply: 'pong:hi' }
    })
    expect(service.getProvider('vcs', 'builtin.git')?.label).toBe('Git')
    const contexts = await service
      .getHooks()
      .runCollector(agentContextProviderHook, { sessionId: 's1', workspacePath: '/repo' }, (id, gen) =>
        service.makeHookContext(id, gen)
      )
    expect(contexts).toEqual([{ id: 'git.status', content: 'repo:/repo' }])

    capturedCtx.persistCache.set('turn:1', { beforeTreeOid: 'abc' })
    expect(capturedCtx.persistCache.get('turn:1')).toEqual({ beforeTreeOid: 'abc' })

    // Start an in-flight RPC and disable the plugin — must abort the call & bump generation
    const inFlight = service.invokeRpc({
      pluginId: 'builtin.git',
      path: ['waitForever'],
      input: undefined,
      callId: 'c1'
    })
    await enteredInFlight
    const disabled = await service.disablePlugin('builtin.git')
    expect(disabled.installState).toBe('installed-disabled')
    expect(disabled.runtimeState).toBe('disposed')
    expect(disabled.generation).toBe(2)
    expect(onDisposeSpy).toHaveBeenCalledTimes(1)
    expect(abortedInFlight).toBe(true)

    const inFlightResult = await inFlight
    expect(inFlightResult.ok).toBe(false)
    if (!inFlightResult.ok) expect(inFlightResult.error.code).toBe(PluginErrorCode.CANCELLED)

    // New RPCs are rejected; providers and hooks are removed
    const rejected = await service.invokeRpc({ pluginId: 'builtin.git', path: ['ping'], input: { value: 'after' } })
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) expect(rejected.error.code).toBe(PluginErrorCode.UNAVAILABLE)
    expect(service.getProvider('vcs', 'builtin.git')).toBeUndefined()

    // Stale generation handle cannot write cache or emit zombie events after disable
    capturedCtx.persistCache.set('zombie', true)
    capturedCtx.events.emit('status', { dirty: true })
    expect(broadcastSpy).not.toHaveBeenCalled()
    expect(persistStore['builtin.git']?.['zombie']).toBeUndefined()
    // Pre-disable persisted cache survived Disable
    expect(persistStore['builtin.git']?.['turn:1']?.value).toEqual({ beforeTreeOid: 'abc' })

    // Clear Cache wipes persisted cache cleanly
    service.clearPluginCache('builtin.git')
    expect(persistStore['builtin.git']).toBeUndefined()
  })

  it('rolls back partial registrations and transitions to faulted if setup throws', async () => {
    const broken = defineServerPlugin({
      id: 'broken.plugin',
      setup(ctx) {
        ctx.hooks.tap(agentContextProviderHook, async () => ({ id: 'leak', content: 'should-not-remain' }))
        throw new Error('init crashed')
      }
    })

    const summary = await service.registerPlugin(broken)
    expect(summary.runtimeState).toBe('faulted')
    expect(summary.lastError).toBe('init crashed')

    const collected = await service
      .getHooks()
      .runCollector(agentContextProviderHook, { sessionId: 's1', workspacePath: '/repo' }, (id, gen) =>
        service.makeHookContext(id, gen)
      )
    expect(collected).toEqual([])
  })
})
