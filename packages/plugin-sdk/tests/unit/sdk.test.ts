import { oc } from '@orpc/contract'
import { describe, expect, it, vi } from 'vitest'

import {
  type CallContext,
  defineCollectorHook,
  defineObserverHook,
  definePolicyHook,
  defineTransformHook,
  HookRegistry,
  implement,
  ORPCError,
  PluginRpcRouterRegistry
} from '../../src/server'
import { DisposableStore, PluginError, PluginErrorCode, type StandardSchemaV1 } from '../../src/shared'
import {
  createPluginRpcClient,
  defineUiPlugin,
  getPluginI18nNamespace,
  normalizePluginLocale,
  type PluginI18nChangeEvent,
  UiPluginRegistry
} from '../../src/ui'

function stringObjectSchema<K extends string>(key: K): StandardSchemaV1<unknown, Record<K, string>> {
  return {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate(value: unknown) {
        if (
          typeof value === 'object' &&
          value !== null &&
          typeof (value as Record<string, unknown>)[key] === 'string'
        ) {
          return { value: value as Record<K, string> }
        }
        return { issues: [{ message: `Expected string field "${key}"` }] }
      }
    }
  }
}

describe('DisposableStore', () => {
  it('runs cleanups in LIFO order, tolerates throwing cleanups, and disposes late additions immediately', () => {
    const order: string[] = []
    const store = new DisposableStore()
    store.addCleanup(() => order.push('first'))
    store.addCleanup(() => {
      order.push('throwing')
      throw new Error('boom')
    })
    store.addCleanup(() => order.push('third'))

    expect(() => store.dispose()).toThrow('boom')
    expect(order).toEqual(['third', 'throwing', 'first'])
    expect(store.isDisposed).toBe(true)

    // Second dispose is a no-op; adding after dispose invokes cleanup immediately.
    store.dispose()
    const lateCleanup = vi.fn()
    store.addCleanup(lateCleanup)
    expect(lateCleanup).toHaveBeenCalledTimes(1)
  })
})

describe('HookRegistry', () => {
  const makeCtx = (pluginId: string, generation: number): CallContext => ({
    signal: new AbortController().signal,
    pluginId,
    generation
  })

  it('supports observe, transform, collect, and policy semantics independently per token', async () => {
    const hooks = new HookRegistry()
    const onDone = defineObserverHook<{ id: string }>('test.done')
    const onBefore = defineTransformHook<{ path: string; count: number }, { path?: string }>('test.before')
    const onProvide = defineCollectorHook<{ id: string }, string>('test.provide')
    const onGate = definePolicyHook<{ op: string }>('test.gate')

    const observed: string[] = []
    const errors: string[] = []
    hooks.tap('p1', 1, onDone, async (input) => {
      observed.push(`p1:${input.id}`)
    })
    hooks.tap('p2', 1, onDone, async () => {
      throw new Error('observer-fail')
    })
    await hooks.runObserver(onDone, { id: '42' }, makeCtx, (id) => errors.push(id))
    expect(observed).toEqual(['p1:42'])
    expect(errors).toEqual(['p2'])

    hooks.tap('p1', 1, onBefore, async (input) => ({ path: `${input.path}/wt` }))
    hooks.tap('p2', 1, onBefore, async () => undefined)
    const transformed = await hooks.runTransform(
      onBefore,
      { path: '/repo', count: 1 },
      (cur, patch) => ({ ...cur, ...patch }),
      makeCtx
    )
    expect(transformed).toEqual({ path: '/repo/wt', count: 1 })

    hooks.tap('p1', 1, onProvide, async () => 'git:main')
    hooks.tap('p2', 1, onProvide, async () => null)
    const collected = await hooks.runCollector(onProvide, { id: '1' }, makeCtx)
    expect(collected).toEqual(['git:main'])

    const secondPolicy = vi.fn(async () => ({ action: 'allow' as const }))
    hooks.tap('p1', 1, onGate, async () => ({ action: 'deny', reason: 'blocked' }))
    hooks.tap('p2', 1, onGate, secondPolicy)
    const decision = await hooks.runPolicy(onGate, { op: 'rm' }, makeCtx)
    expect(decision).toEqual({ action: 'deny', reason: 'blocked' })
    expect(secondPolicy).not.toHaveBeenCalled()
  })
})

describe('oRPC contract-first server + client roundtrip', () => {
  const sampleContract = {
    repo: {
      echo: oc.input(stringObjectSchema('name')).output(stringObjectSchema('greeting')),
      failDomain: oc.input(stringObjectSchema('name')),
      slow: oc.input(stringObjectSchema('name'))
    }
  }

  it('routes typed calls, validates Standard Schema input, preserves open domain errors, enforces generation fence, and cancels via AbortSignal', async () => {
    const registry = new PluginRpcRouterRegistry()
    const osContract = implement(sampleContract).$context<CallContext>()
    const router = osContract.router({
      repo: {
        echo: osContract.repo.echo.handler(async ({ input, context }) => ({
          greeting: `${context.pluginId}@${context.generation}:${input.name}`
        })),
        failDomain: osContract.repo.failDomain.handler(async ({ input }) => {
          throw new ORPCError('GIT_MERGE_CONFLICT', {
            message: `Conflict in ${input.name}`,
            data: { file: input.name }
          })
        }),
        slow: osContract.repo.slow.handler(async ({ context }) => {
          if (context.signal.aborted) throw new Error('aborted')
          await new Promise<void>((_, reject) => {
            context.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
          return { ok: true }
        })
      }
    })

    registry.register('builtin.git', 3, router)

    const client = createPluginRpcClient<typeof sampleContract>(
      'builtin.git',
      async (pluginId, path, input, signal) => {
        const response = await registry.invoke(pluginId, path, input, {
          signal: signal ?? new AbortController().signal,
          pluginId,
          generation: 3
        })
        if (response.ok) return response.data
        throw PluginError.fromJSON(response.error)
      }
    )

    // 1. Happy path typed roundtrip
    expect(await client.repo.echo({ name: 'main' })).toEqual({ greeting: 'builtin.git@3:main' })

    // 2. Standard Schema validation error maps to INVALID_ARGUMENT
    const invalidRes = await registry.invoke(
      'builtin.git',
      ['repo', 'echo'],
      { name: 123 },
      {
        signal: new AbortController().signal,
        pluginId: 'builtin.git',
        generation: 3
      }
    )
    expect(invalidRes.ok).toBe(false)
    if (!invalidRes.ok) {
      expect(invalidRes.error.code).toBe(PluginErrorCode.INVALID_ARGUMENT)
    }

    // 3. Open domain error code & data survive serialization
    await expect(client.repo.failDomain({ name: 'README.md' })).rejects.toMatchObject({
      name: 'PluginError',
      code: 'GIT_MERGE_CONFLICT',
      data: { file: 'README.md' }
    })

    // 4. Stale generation fence rejects call before dispatch
    const staleRes = await registry.invoke(
      'builtin.git',
      ['repo', 'echo'],
      { name: 'main' },
      {
        signal: new AbortController().signal,
        pluginId: 'builtin.git',
        generation: 2
      }
    )
    expect(staleRes.ok).toBe(false)
    if (!staleRes.ok) {
      expect(staleRes.error.code).toBe(PluginErrorCode.UNAVAILABLE)
      expect(staleRes.error.outcome).toBe('not-dispatched')
    }

    // 5. Prototype-chain traversal is blocked
    const protoRes = await registry.invoke('builtin.git', ['__proto__', 'toString'], undefined, {
      signal: new AbortController().signal,
      pluginId: 'builtin.git',
      generation: 3
    })
    expect(protoRes.ok).toBe(false)
    if (!protoRes.ok) expect(protoRes.error.code).toBe(PluginErrorCode.NOT_FOUND)

    // 6. AbortSignal cancellation maps to CANCELLED
    const controller = new AbortController()
    const pending = client.repo.slow({ name: 'long' }, { signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toMatchObject({
      name: 'PluginError',
      code: PluginErrorCode.CANCELLED
    })
  })
})

describe('UiPluginRegistry', () => {
  it('orders slots deterministically, cleans up on disable, and rolls back failed setup', () => {
    const registry = new UiPluginRegistry()
    const Dummy = () => null

    registry.registerPlugin(
      defineUiPlugin({
        id: 'builtin.git',
        setup(ctx) {
          ctx.slots.register('agent.session.header', { id: 'git.branch', order: 20, component: Dummy })
          ctx.settings.register({ titleKey: 'git.title' })
        }
      })
    )
    registry.registerPlugin(
      defineUiPlugin({
        id: 'builtin.github',
        setup(ctx) {
          ctx.slots.register('agent.session.header', { id: 'github.pr', order: 10, component: Dummy })
        }
      })
    )

    expect(registry.getSlotEntries('agent.session.header').map((e) => e.contribution.id)).toEqual([
      'github.pr',
      'git.branch'
    ])
    expect(registry.getSettingsPage('builtin.git')?.contribution.titleKey).toBe('git.title')

    registry.disablePlugin('builtin.git')
    expect(registry.getSlotEntries('agent.session.header').map((e) => e.contribution.id)).toEqual(['github.pr'])
    expect(registry.getSettingsPage('builtin.git')).toBeUndefined()

    expect(() =>
      registry.registerPlugin(
        defineUiPlugin({
          id: 'broken.plugin',
          setup(ctx) {
            ctx.slots.register('agent.session.header', { id: 'broken.pill', component: Dummy })
            throw new Error('setup boom')
          }
        })
      )
    ).toThrow('setup boom')
    expect(registry.getSlotEntries('agent.session.header').map((e) => e.contribution.id)).toEqual(['github.pr'])
    expect(registry.isEnabled('broken.plugin')).toBe(false)
  })

  it('normalizes plugin locales and emits dispose events when plugins with i18n resources or loaders disable', () => {
    expect(normalizePluginLocale('en-us')).toBe('en-US')
    expect(normalizePluginLocale('zh_CN')).toBe('zh-CN')
    expect(normalizePluginLocale('zh')).toBe('zh-CN')
    expect(normalizePluginLocale('ja-jp')).toBe('ja-JP')
    expect(getPluginI18nNamespace('builtin.git')).toBe('plugin:builtin.git')

    const registry = new UiPluginRegistry()
    const events: PluginI18nChangeEvent[] = []
    registry.onI18nChange((event) => events.push(event))

    registry.registerPlugin(
      defineUiPlugin({
        id: 'builtin.git',
        setup(ctx) {
          ctx.i18n.registerResources({ 'en-us': { 'changes.title': 'Changes' } })
          ctx.i18n.registerLoaders({ 'zh-cn': async () => ({ 'changes.title': '变更' }) })
        }
      })
    )

    expect(events[0]).toMatchObject({
      type: 'resources',
      pluginId: 'builtin.git',
      resources: { 'en-US': { 'changes.title': 'Changes' } }
    })
    expect(events[1]).toMatchObject({ type: 'loaders', pluginId: 'builtin.git' })

    registry.disablePlugin('builtin.git')
    expect(events.some((event) => event.type === 'dispose' && event.pluginId === 'builtin.git')).toBe(true)
  })
})
