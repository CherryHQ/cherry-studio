import { oc } from '@orpc/contract'
import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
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
import {
  assertValidPluginId,
  assertValidPluginSettingKey,
  DisposableStore,
  isValidPluginSettingKey,
  MAX_PLUGIN_SETTING_KEY_LENGTH,
  PLUGIN_ID_PATTERN,
  PluginError,
  PluginErrorCode,
  type StandardSchemaV1
} from '../../src/shared'
import {
  appLaunchpadPageSlot,
  createPluginRpcClient,
  defineSlot,
  defineUiPlugin,
  getPluginContextKey,
  getPluginI18nNamespace,
  normalizePluginLocale,
  PluginDiffView,
  type PluginDiffViewProps,
  type PluginI18nChangeEvent,
  type PluginUiHostBridge,
  PluginUiHostProvider,
  resolvePluginSvgIconSrc,
  type SlotContributionBase,
  UiPluginRegistry,
  useOptionalPluginUiHostBridge
} from '../../src/ui'
import {
  type AgentDiffSourceContribution,
  agentDiffSourceSlot,
  type AgentSessionPluginBridgeValue,
  AgentSessionPluginProvider,
  type DiffFileSummary,
  type DiffReviewTarget
} from '../../src/ui/agent'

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

describe('assertValidPluginId', () => {
  it('accepts safe lowercase identifiers and rejects malformed or path-traversal IDs', () => {
    for (const valid of ['a', 'fixture.alpha', 'my-plugin_v2']) {
      expect(PLUGIN_ID_PATTERN.test(valid)).toBe(true)
      expect(() => assertValidPluginId(valid)).not.toThrow()
    }

    for (const invalid of [
      '',
      'fixture:alpha',
      'Fixture.Alpha',
      '.leading',
      '-leading',
      'a..b',
      'a/b',
      'x'.repeat(129)
    ]) {
      expect(() => assertValidPluginId(invalid)).toThrowError(PluginError)
      try {
        assertValidPluginId(invalid)
      } catch (err) {
        expect(err).toMatchObject({ code: PluginErrorCode.INVALID_ARGUMENT })
      }
    }
  })
})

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
  const makeCtxWithSignal = (pluginId: string, generation: number, signal?: AbortSignal): CallContext => ({
    signal: signal ?? new AbortController().signal,
    pluginId,
    generation
  })

  it('supports observe, transform, collect, and policy semantics independently per token', async () => {
    const hooks = new HookRegistry()
    const onDone = defineObserverHook<{ id: string }>('fixture.done')
    const onBefore = defineTransformHook<{ path: string; count: number }, { path?: string }>('fixture.before')
    const onProvide = defineCollectorHook<{ id: string }, string>('fixture.provide')
    const onGate = definePolicyHook<{ op: string }>('fixture.gate')

    const observed: string[] = []
    const errors: string[] = []
    hooks.tap('fixture.alpha', 1, onDone, async (input) => {
      observed.push(`alpha:${input.id}`)
    })
    hooks.tap('fixture.beta', 1, onDone, async () => {
      throw new Error('observer-fail')
    })
    await hooks.runObserver(onDone, { id: '42' }, makeCtx, (id) => errors.push(id))
    expect(observed).toEqual(['alpha:42'])
    expect(errors).toEqual(['fixture.beta'])

    hooks.tap('fixture.alpha', 1, onBefore, async (input) => ({ path: `${input.path}/sub` }))
    hooks.tap('fixture.beta', 1, onBefore, async () => undefined)
    const transformed = await hooks.runTransform(
      onBefore,
      { path: '/workspace', count: 1 },
      (cur, patch) => ({ ...cur, ...patch }),
      makeCtx
    )
    expect(transformed).toEqual({ path: '/workspace/sub', count: 1 })

    hooks.tap('fixture.alpha', 1, onProvide, async () => 'context:alpha')
    hooks.tap('fixture.beta', 1, onProvide, async () => null)
    const collected = await hooks.runCollector(onProvide, { id: '1' }, makeCtx)
    expect(collected).toEqual(['context:alpha'])

    const secondPolicy = vi.fn(async () => ({ action: 'allow' as const }))
    hooks.tap('fixture.alpha', 1, onGate, async () => ({ action: 'deny', reason: 'blocked' }))
    hooks.tap('fixture.beta', 1, onGate, secondPolicy)
    const decision = await hooks.runPolicy(onGate, { op: 'delete' }, makeCtx)
    expect(decision).toEqual({ action: 'deny', reason: 'blocked' })
    expect(secondPolicy).not.toHaveBeenCalled()
  })

  it('reports only onTimeout when a timed-out collector handler rejects on abort', async () => {
    vi.useFakeTimers()
    try {
      const hooks = new HookRegistry()
      const onProvide = defineCollectorHook<{ id: string }, string>('fixture.provide')
      const onError = vi.fn()
      const onTimeout = vi.fn()
      let syncAbortSignal: AbortSignal | undefined
      let asyncAbortSignal: AbortSignal | undefined

      hooks.tap('fixture.fast', 1, onProvide, async () => 'context:fast')
      hooks.tap('fixture.syncAbort', 1, onProvide, (_input, ctx) => {
        syncAbortSignal = ctx.signal
        return new Promise<string | null>((_resolve, reject) => {
          ctx.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
        })
      })
      hooks.tap('fixture.asyncAbort', 1, onProvide, (_input, ctx) => {
        asyncAbortSignal = ctx.signal
        return new Promise<string | null>((_resolve, reject) => {
          ctx.signal.addEventListener(
            'abort',
            () => {
              queueMicrotask(() => reject(new DOMException('Aborted', 'AbortError')))
            },
            { once: true }
          )
        })
      })
      hooks.tap('fixture.failing', 1, onProvide, async () => {
        throw new Error('plugin-boom')
      })

      const pending = hooks.runCollector(onProvide, { id: '1' }, makeCtxWithSignal, onError, {
        timeoutMs: 100,
        onTimeout
      })
      await vi.advanceTimersByTimeAsync(100)
      const collected = await pending

      expect(collected).toEqual(['context:fast'])
      expect(syncAbortSignal?.aborted).toBe(true)
      expect(asyncAbortSignal?.aborted).toBe(true)
      expect(onTimeout.mock.calls.map(([id]) => id).toSorted()).toEqual(['fixture.asyncAbort', 'fixture.syncAbort'])
      expect(onError).toHaveBeenCalledTimes(1)
      expect(onError).toHaveBeenCalledWith('fixture.failing', expect.objectContaining({ message: 'plugin-boom' }))
    } finally {
      vi.useRealTimers()
    }
  })

  it('propagates a throwing onTimeout callback cleanly without hanging runCollector', async () => {
    vi.useFakeTimers()
    try {
      const hooks = new HookRegistry()
      const onProvide = defineCollectorHook<{ id: string }, string>('fixture.provide')
      const onError = vi.fn()

      hooks.tap('fixture.slow', 1, onProvide, () => new Promise<string | null>(() => {}))

      const pending = hooks.runCollector(onProvide, { id: '1' }, makeCtxWithSignal, onError, {
        timeoutMs: 100,
        onTimeout: () => {
          throw new Error('timeout-callback-boom')
        }
      })
      const assertion = expect(pending).rejects.toThrow('timeout-callback-boom')
      await vi.advanceTimersByTimeAsync(100)
      await assertion
      expect(onError).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('oRPC contract-first server + client roundtrip', () => {
  const sampleContract = {
    items: {
      echo: oc.input(stringObjectSchema('name')).output(stringObjectSchema('greeting')),
      failDomain: oc.input(stringObjectSchema('name')),
      slow: oc.input(stringObjectSchema('name'))
    }
  }

  it('routes typed calls, validates Standard Schema input, preserves open domain errors, enforces generation fence, and cancels via AbortSignal', async () => {
    const registry = new PluginRpcRouterRegistry()
    const osContract = implement(sampleContract).$context<CallContext>()
    const router = osContract.router({
      items: {
        echo: osContract.items.echo.handler(async ({ input, context }) => ({
          greeting: `${context.pluginId}@${context.generation}:${input.name}`
        })),
        failDomain: osContract.items.failDomain.handler(async ({ input }) => {
          throw new ORPCError('DEMO_CONFLICT', {
            message: `Conflict in ${input.name}`,
            data: { item: input.name }
          })
        }),
        slow: osContract.items.slow.handler(async ({ context }) => {
          if (context.signal.aborted) throw new Error('aborted')
          await new Promise<void>((_, reject) => {
            context.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
          return { ok: true }
        })
      }
    })

    registry.register('fixture.alpha', 3, router)

    const client = createPluginRpcClient<typeof sampleContract>(
      'fixture.alpha',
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

    expect(await client.items.echo({ name: 'hello' })).toEqual({ greeting: 'fixture.alpha@3:hello' })

    const invalidRes = await registry.invoke(
      'fixture.alpha',
      ['items', 'echo'],
      { name: 123 },
      {
        signal: new AbortController().signal,
        pluginId: 'fixture.alpha',
        generation: 3
      }
    )
    expect(invalidRes.ok).toBe(false)
    if (!invalidRes.ok) {
      expect(invalidRes.error.code).toBe(PluginErrorCode.INVALID_ARGUMENT)
    }

    await expect(client.items.failDomain({ name: 'doc.txt' })).rejects.toMatchObject({
      name: 'PluginError',
      code: 'DEMO_CONFLICT',
      data: { item: 'doc.txt' }
    })

    const staleRes = await registry.invoke(
      'fixture.alpha',
      ['items', 'echo'],
      { name: 'hello' },
      {
        signal: new AbortController().signal,
        pluginId: 'fixture.alpha',
        generation: 2
      }
    )
    expect(staleRes.ok).toBe(false)
    if (!staleRes.ok) {
      expect(staleRes.error.code).toBe(PluginErrorCode.UNAVAILABLE)
      expect(staleRes.error.outcome).toBe('not-dispatched')
    }

    const protoRes = await registry.invoke('fixture.alpha', ['__proto__', 'toString'], undefined, {
      signal: new AbortController().signal,
      pluginId: 'fixture.alpha',
      generation: 3
    })
    expect(protoRes.ok).toBe(false)
    if (!protoRes.ok) expect(protoRes.error.code).toBe(PluginErrorCode.NOT_FOUND)

    const controller = new AbortController()
    const pending = client.items.slow({ name: 'long' }, { signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toMatchObject({
      name: 'PluginError',
      code: PluginErrorCode.CANCELLED
    })
  })
})

describe('UiPluginRegistry', () => {
  interface DemoBadgeSlot extends SlotContributionBase {
    readonly label: string
  }

  const demoHeaderSlot = defineSlot<DemoBadgeSlot>('demo.header')

  it('orders slots deterministically via typed SlotToken, cleans up on disable, and rolls back failed setup', () => {
    const registry = new UiPluginRegistry()

    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.alpha',
        setup(ctx) {
          ctx.slots.register(demoHeaderSlot, { id: 'alpha.badge', order: 20, label: 'Alpha' })
          ctx.settings.register({ titleKey: 'alpha.title' })
        }
      })
    )
    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.beta',
        setup(ctx) {
          ctx.slots.register(demoHeaderSlot, { id: 'beta.badge', order: 10, label: 'Beta' })
        }
      })
    )

    expect(registry.getSlotEntries(demoHeaderSlot).map((e) => e.contribution.id)).toEqual(['beta.badge', 'alpha.badge'])
    expect(registry.getSettingsPage('fixture.alpha')?.contribution.titleKey).toBe('alpha.title')

    registry.disablePlugin('fixture.alpha')
    expect(registry.getSlotEntries(demoHeaderSlot).map((e) => e.contribution.id)).toEqual(['beta.badge'])
    expect(registry.getSettingsPage('fixture.alpha')).toBeUndefined()

    expect(() =>
      registry.registerPlugin(
        defineUiPlugin({
          id: 'fixture.broken',
          setup(ctx) {
            ctx.slots.register(demoHeaderSlot, { id: 'broken.badge', label: 'Broken' })
            throw new Error('setup boom')
          }
        })
      )
    ).toThrow('setup boom')
    expect(registry.getSlotEntries(demoHeaderSlot).map((e) => e.contribution.id)).toEqual(['beta.badge'])
    expect(registry.isEnabled('fixture.broken')).toBe(false)
  })

  it('normalizes plugin locales, scopes context keys, and emits dispose events when plugins disable', () => {
    expect(normalizePluginLocale('en-us')).toBe('en-US')
    expect(normalizePluginLocale('zh_CN')).toBe('zh-CN')
    expect(normalizePluginLocale('zh')).toBe('zh-CN')
    expect(normalizePluginLocale('ja-jp')).toBe('ja-JP')
    expect(getPluginI18nNamespace('fixture.alpha')).toBe('plugin:fixture.alpha')
    expect(getPluginContextKey('fixture.alpha', 'ready')).toBe('plugin.fixture.alpha.ready')

    const registry = new UiPluginRegistry()
    const events: PluginI18nChangeEvent[] = []
    registry.onI18nChange((event) => events.push(event))

    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.alpha',
        setup(ctx) {
          ctx.i18n.registerResources({ 'en-us': { 'panel.title': 'Demo' } })
          ctx.i18n.registerLoaders({ 'zh-cn': async () => ({ 'panel.title': '示例' }) })
        }
      })
    )

    expect(events[0]).toMatchObject({
      type: 'sync',
      pluginId: 'fixture.alpha',
      resources: { 'en-US': { 'panel.title': 'Demo' } },
      loaders: {}
    })
    expect(events[1]).toMatchObject({
      type: 'sync',
      pluginId: 'fixture.alpha',
      resources: { 'en-US': { 'panel.title': 'Demo' } },
      loaders: { 'zh-CN': expect.any(Function) }
    })

    registry.disablePlugin('fixture.alpha')
    expect(events.some((event) => event.type === 'dispose' && event.pluginId === 'fixture.alpha')).toBe(true)

    expect(() =>
      registry.registerPlugin(
        defineUiPlugin({
          id: 'bad:plugin..id',
          setup() {}
        })
      )
    ).toThrowError(PluginError)
  })

  it('retains static settings and i18n metadata while disabled, rolls back only setup i18n additions, and removes static metadata on unregister', () => {
    const registry = new UiPluginRegistry()
    const events: PluginI18nChangeEvent[] = []
    registry.onI18nChange((event) => events.push(event))

    const reg = registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.static',
        i18n: {
          resources: { 'en-us': { 'plugin.title': 'Static Plugin' } }
        },
        settings: {
          titleKey: 'plugin.title',
          schema: [{ key: 'flag', type: 'boolean', labelKey: 'plugin.title', defaultValue: true }]
        },
        setup(ctx) {
          ctx.slots.register(demoHeaderSlot, { id: 'static.badge', label: 'Badge' })
          ctx.i18n.registerResources({
            'en-us': { 'panel.dynamic': 'Dynamic Value' },
            'fr-fr': { 'panel.dynamic': 'Valeur Dynamique' }
          })
          ctx.i18n.registerLoaders({ 'zh-cn': async () => ({ 'panel.dynamic': '动态值' }) })
        }
      })
    )

    expect(registry.getSettingsPage('fixture.static')?.contribution.titleKey).toBe('plugin.title')
    expect(registry.getSlotEntries(demoHeaderSlot).map((e) => e.contribution.id)).toEqual(['static.badge'])

    const eventsBeforeDisable = events.length
    registry.disablePlugin('fixture.static')
    expect(registry.getSlotEntries(demoHeaderSlot)).toEqual([])
    expect(registry.getSettingsPage('fixture.static')?.contribution.titleKey).toBe('plugin.title')
    expect(events.slice(eventsBeforeDisable).some((event) => event.type === 'dispose')).toBe(false)
    expect(events.at(-1)).toEqual({
      type: 'sync',
      pluginId: 'fixture.static',
      resources: { 'en-US': { 'plugin.title': 'Static Plugin' } },
      loaders: {}
    })

    reg.dispose()
    expect(registry.getSettingsPage('fixture.static')).toBeUndefined()
    expect(events.at(-1)).toEqual({ type: 'dispose', pluginId: 'fixture.static' })
  })

  it('notifies ctx.onCacheCleared only for matching pluginId and unsubscribes on disable', () => {
    const registry = new UiPluginRegistry()
    const alphaScopes: Array<'cache' | 'data'> = []
    const betaScopes: Array<'cache' | 'data'> = []

    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.alpha',
        setup(ctx) {
          ctx.onCacheCleared((scope) => alphaScopes.push(scope))
        }
      })
    )
    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.beta',
        setup(ctx) {
          ctx.onCacheCleared((scope) => betaScopes.push(scope))
        }
      })
    )

    registry.notifyStorageCleared('fixture.alpha', 'cache')
    registry.notifyStorageCleared('fixture.alpha', 'data')
    expect(alphaScopes).toEqual(['cache', 'data'])
    expect(betaScopes).toEqual([])

    registry.disablePlugin('fixture.alpha')
    registry.notifyStorageCleared('fixture.alpha', 'cache')
    expect(alphaScopes).toEqual(['cache', 'data'])
  })
})

describe('plugin setting key contract', () => {
  it('accepts keys up to MAX_PLUGIN_SETTING_KEY_LENGTH and rejects empty, oversized, and reserved keys', () => {
    const maxKey = 'k'.repeat(MAX_PLUGIN_SETTING_KEY_LENGTH)
    expect(isValidPluginSettingKey(maxKey)).toBe(true)
    expect(() => assertValidPluginSettingKey(maxKey)).not.toThrow()
    expect(isValidPluginSettingKey('section.field-1_ok')).toBe(true)

    for (const badKey of ['', 'k'.repeat(MAX_PLUGIN_SETTING_KEY_LENGTH + 1), '__proto__', 'constructor', 'prototype']) {
      expect(isValidPluginSettingKey(badKey)).toBe(false)
      expect(() => assertValidPluginSettingKey(badKey)).toThrowError(PluginError)
    }

    const registry = new UiPluginRegistry()
    for (const badKey of ['__proto__', 'k'.repeat(MAX_PLUGIN_SETTING_KEY_LENGTH + 1)]) {
      expect(() =>
        registry.registerPlugin(
          defineUiPlugin({
            id: `fixture.bad.${badKey === '__proto__' ? 'proto' : 'long'}`,
            settings: {
              titleKey: 'plugin.title',
              schema: [{ key: badKey, type: 'boolean', labelKey: 'plugin.title', defaultValue: false }]
            },
            setup() {}
          })
        )
      ).toThrowError(PluginError)
    }
  })
})

describe('agentDiffSourceSlot and AgentSessionPluginProvider', () => {
  const sampleFile: DiffFileSummary = {
    path: 'src/index.ts',
    previousPath: null,
    kind: 'modified',
    additions: 3,
    deletions: 1,
    binary: false
  }

  it('orders agentDiffSourceSlot entries deterministically and removes them when the plugin disables', async () => {
    const registry = new UiPluginRegistry()
    const makeSource = (id: string, order: number): AgentDiffSourceContribution => ({
      id,
      order,
      listScopes: () => [{ id: `${id}:workspace`, kind: 'workspace', label: `${id} changes` }],
      listFiles: async () => [sampleFile],
      loadFileDiff: async () => ({
        format: 'hunks',
        path: sampleFile.path,
        previousPath: null,
        kind: 'modified',
        binary: false,
        hunks: [{ oldString: 'a', newString: 'b' }],
        truncated: false
      })
    })

    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.second',
        setup(ctx) {
          ctx.slots.register(agentDiffSourceSlot, makeSource('second', 20))
        }
      })
    )
    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.first',
        setup(ctx) {
          ctx.slots.register(agentDiffSourceSlot, makeSource('first', 10))
        }
      })
    )

    const entries = registry.getSlotEntries(agentDiffSourceSlot)
    expect(entries.map((entry) => entry.contribution.id)).toEqual(['first', 'second'])

    const files = await entries[0].contribution.listFiles(
      { scope: { sessionId: 's1', workspaceId: 'w1', workspacePath: '/tmp/ws', isStreaming: false } },
      'first:workspace'
    )
    expect(files).toEqual([sampleFile])

    registry.disablePlugin('fixture.first')
    expect(registry.getSlotEntries(agentDiffSourceSlot).map((entry) => entry.contribution.id)).toEqual(['second'])
  })

  it('provides a default no-op openDiffReview action and preserves custom overrides', () => {
    const defaultTree = AgentSessionPluginProvider({
      scope: null,
      children: null
    }) as ReactElement<{ value: AgentSessionPluginBridgeValue }>

    expect(() => defaultTree.props.value.actions.openDiffReview({ kind: 'turn', turnId: 'turn-1' })).not.toThrow()

    const customOpen = vi.fn<(target?: DiffReviewTarget) => void>()
    const customTree = AgentSessionPluginProvider({
      scope: { sessionId: 's1', workspaceId: null, workspacePath: '/tmp/ws', isStreaming: false },
      actions: { openDiffReview: customOpen },
      children: null
    }) as ReactElement<{ value: AgentSessionPluginBridgeValue }>

    customTree.props.value.actions.openDiffReview({ kind: 'tool-call', toolCallId: 'tc-1', filePath: 'a.ts' })
    expect(customOpen).toHaveBeenCalledWith({ kind: 'tool-call', toolCallId: 'tc-1', filePath: 'a.ts' })
  })

  it('returns null from useOptionalPluginUiHostBridge outside PluginUiHostProvider and resolves bridge inside it', () => {
    let outsideBridge: PluginUiHostBridge | null | undefined
    let insideBridge: PluginUiHostBridge | null | undefined

    function CaptureOutside() {
      outsideBridge = useOptionalPluginUiHostBridge()
      return null
    }

    function CaptureInside() {
      insideBridge = useOptionalPluginUiHostBridge()
      return null
    }

    const hostBridge: PluginUiHostBridge = {
      useHostActions: () => ({ notify: vi.fn(), openExternalUrl: vi.fn(async () => {}) }),
      invokeRpc: vi.fn(async () => null),
      subscribeEvent: () => () => {},
      usePersistCache: (_pluginId, _key, initialValue) => [initialValue, vi.fn()] as const,
      useContextKey: () => {},
      useTranslation: () => ({ t: (key) => key })
    }

    renderToStaticMarkup(createElement(CaptureOutside))
    renderToStaticMarkup(
      createElement(PluginUiHostProvider, { bridge: hostBridge, children: createElement(CaptureInside) })
    )

    expect(outsideBridge).toBeNull()
    expect(insideBridge).toBe(hostBridge)
  })

  it('delegates PluginDiffView props to bridge.DiffViewComponent and renders nothing when omitted', () => {
    const receivedProps: PluginDiffViewProps<unknown>[] = []
    const DiffViewComponent = (props: PluginDiffViewProps<unknown>) => {
      receivedProps.push(props)
      return createElement('div', { 'data-diff-style': props.diffStyle }, props.source.filePath)
    }

    const baseBridge: PluginUiHostBridge = {
      useHostActions: () => ({ notify: vi.fn(), openExternalUrl: vi.fn(async () => {}) }),
      invokeRpc: vi.fn(async () => null),
      subscribeEvent: () => () => {},
      usePersistCache: (_pluginId, _key, initialValue) => [initialValue, vi.fn()] as const,
      useContextKey: () => {},
      useTranslation: () => ({ t: (key) => key })
    }

    const emptyHtml = renderToStaticMarkup(
      createElement(PluginUiHostProvider, {
        bridge: baseBridge,
        children: createElement(PluginDiffView, {
          source: { kind: 'patch', filePath: 'src/a.ts', patch: '@@ -1 +1 @@\n-a\n+b' }
        })
      })
    )
    expect(emptyHtml).toBe('')

    const annotation = { side: 'additions' as const, lineNumber: 1, metadata: { label: 'note' } }
    const html = renderToStaticMarkup(
      createElement(PluginUiHostProvider, {
        bridge: { ...baseBridge, DiffViewComponent },
        children: createElement(PluginDiffView<{ label: string }>, {
          source: { kind: 'patch', filePath: 'src/a.ts', patch: '@@ -1 +1 @@\n-a\n+b' },
          diffStyle: 'split',
          lineAnnotations: [annotation],
          renderAnnotation: (item) => item.metadata.label
        })
      })
    )
    expect(html).toContain('data-diff-style="split"')
    expect(html).toContain('src/a.ts')
    expect(receivedProps).toHaveLength(1)
    expect(receivedProps[0].lineAnnotations).toEqual([annotation])
    expect(receivedProps[0].renderAnnotation?.({ ...annotation, metadata: { label: 'note' } })).toBe('note')
  })

  it('validates and normalizes safe SVG icon sources while rejecting untrusted schemes', () => {
    expect(resolvePluginSvgIconSrc('<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>')).toBe(
      `data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>')}`
    )
    expect(resolvePluginSvgIconSrc('  <?xml version="1.0" encoding="UTF-8"?>\n<svg viewBox="0 0 16 16"></svg>  ')).toBe(
      `data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg viewBox="0 0 16 16"></svg>')}`
    )
    expect(resolvePluginSvgIconSrc('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=')).toBe(
      'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='
    )
    expect(resolvePluginSvgIconSrc('./assets/icon.svg')).toBe('./assets/icon.svg')
    expect(resolvePluginSvgIconSrc('../shared/icon.svg')).toBe('../shared/icon.svg')
    expect(resolvePluginSvgIconSrc('/assets/icon.svg')).toBe('/assets/icon.svg')
    expect(resolvePluginSvgIconSrc('blob:http://localhost/1234')).toBe('blob:http://localhost/1234')
    expect(resolvePluginSvgIconSrc('http://localhost:5173/icon.svg')).toBe('http://localhost:5173/icon.svg')
    expect(resolvePluginSvgIconSrc('http://127.0.0.1:4173/icon.svg')).toBe('http://127.0.0.1:4173/icon.svg')

    for (const rejected of [
      '',
      '   ',
      'javascript:alert(1)',
      'vbscript:msgbox(1)',
      'data:text/html,<script>alert(1)</script>',
      'https://cdn.example/icon.svg',
      '//cdn.example/icon.svg'
    ]) {
      expect(resolvePluginSvgIconSrc(rejected)).toBeNull()
    }
  })

  it('exposes appLaunchpadPageSlot and UiPluginRegistry.getPluginIcon with static settings fallback', () => {
    const registry = new UiPluginRegistry()
    const ComponentIcon = () => null
    const SettingsIcon = () => null
    const PageBody = () => null

    const regBoth = registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.alpha',
        icon: ComponentIcon,
        svgIcon: '<svg viewBox="0 0 16 16"></svg>',
        settings: {
          titleKey: 'settings.title',
          icon: SettingsIcon,
          svgIcon: './fallback.svg'
        },
        setup(ctx) {
          ctx.slots.register(appLaunchpadPageSlot, {
            id: 'main',
            titleKey: 'page.main',
            svgIcon: '<svg viewBox="0 0 16 16"></svg>',
            component: PageBody
          })
          ctx.slots.register(appLaunchpadPageSlot, {
            id: 'secondary',
            titleKey: 'page.secondary',
            icon: ComponentIcon,
            component: PageBody
          })
        }
      })
    )

    const regDisabledSettingsIcon = registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.beta',
        settings: {
          titleKey: 'settings.beta',
          icon: SettingsIcon,
          svgIcon: './beta.svg'
        },
        setup() {}
      }),
      { enabled: false }
    )

    expect(registry.getPluginIcon('fixture.alpha')).toEqual({
      icon: ComponentIcon,
      svgIcon: '<svg viewBox="0 0 16 16"></svg>'
    })
    expect(registry.getPluginIcon('fixture.beta')).toEqual({
      icon: SettingsIcon,
      svgIcon: './beta.svg'
    })
    expect(registry.getPluginIcon('fixture.missing')).toBeUndefined()
    expect(registry.getSlotEntries(appLaunchpadPageSlot).map((entry) => entry.contribution.id)).toEqual([
      'main',
      'secondary'
    ])

    regBoth.dispose()
    regDisabledSettingsIcon.dispose()
    expect(registry.getPluginIcon('fixture.alpha')).toBeUndefined()
    expect(registry.getPluginIcon('fixture.beta')).toBeUndefined()
  })
})
