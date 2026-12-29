import { oc } from '@orpc/contract'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

import { createPluginApi } from '../../src/api'
import {
  AgentSessionPluginProvider,
  createPluginRpcClient,
  PluginScopeProvider,
  type PluginUiHostBridge,
  PluginUiHostProvider,
  useOptionalPluginUiHostBridge
} from '../../src/host'
import { type CallContext, implement, ORPCError, invokePluginRpc } from '../../src/server'
import {
  assertValidPluginId,
  assertValidPluginSettingKey,
  defineEvent,
  DisposableStore,
  isDefinedPluginEvent,
  isValidPluginSettingKey,
  MAX_PLUGIN_SETTING_KEY_LENGTH,
  PLUGIN_ID_PATTERN,
  PluginError,
  PluginErrorCode,
  type StandardSchemaV1
} from '../../src/shared'
import {
  appLaunchpadPageSlot,
  type AppLaunchpadPageSlotContribution,
  normalizePluginLocale,
  PluginDiffView,
  type PluginDiffViewProps,
  resolvePluginSvgIconSrc,
  usePersistCache,
  useSharedCache,
  usePluginContextKey,
  usePluginEventSubscriber,
  usePluginRpcClient,
  usePluginTranslation,
  useWindow
} from '../../src/ui'
import {
  type AgentSessionActions,
  type DiffReviewTarget,
  formatWorkspaceEnvironmentName,
  useAgentSessionActions
} from '../../src/ui/agent'
import { useOptionalBoundPluginScope } from '../../src/ui/scope'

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

describe('oRPC contract-first server + client roundtrip', () => {
  const sampleContract = {
    items: {
      echo: oc.input(stringObjectSchema('name')).output(stringObjectSchema('greeting')),
      failDomain: oc.input(stringObjectSchema('name')),
      slow: oc.input(stringObjectSchema('name'))
    }
  }

  it('routes typed calls, validates Standard Schema input, preserves open domain errors, and cancels via AbortSignal', async () => {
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

    const client = createPluginRpcClient<typeof sampleContract>(
      'fixture.alpha',
      async (pluginId, path, input, signal) => {
        const response = await invokePluginRpc(router, path, input, {
          signal: signal ?? new AbortController().signal,
          pluginId,
          generation: 3
        })
        if (response.ok) return response.data
        throw PluginError.fromJSON(response.error)
      }
    )

    expect(await client.items.echo({ name: 'hello' })).toEqual({ greeting: 'fixture.alpha@3:hello' })

    const invalidRes = await invokePluginRpc(
      router,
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

    const protoRes = await invokePluginRpc(router, ['__proto__', 'toString'], undefined, {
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
  })
})

describe('AgentSessionPluginProvider', () => {
  it('provides a default no-op openDiffReview action and preserves custom overrides', () => {
    let capturedActions!: AgentSessionActions
    function CaptureActions() {
      capturedActions = useAgentSessionActions()
      return null
    }

    renderToStaticMarkup(createElement(AgentSessionPluginProvider, { scope: null }, createElement(CaptureActions)))
    expect(() => capturedActions.openDiffReview({ kind: 'turn', turnId: 'turn-1' })).not.toThrow()

    const customOpen = vi.fn<(target?: DiffReviewTarget) => void>()
    renderToStaticMarkup(
      createElement(
        AgentSessionPluginProvider,
        {
          scope: { sessionId: 's1', workspaceId: null, workspacePath: '/tmp/ws', isStreaming: false },
          actions: { openDiffReview: customOpen }
        },
        createElement(CaptureActions)
      )
    )

    capturedActions.openDiffReview({ kind: 'tool-call', toolCallId: 'tc-1', filePath: 'a.ts' })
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
      invokeRpc: vi.fn(async () => null),
      subscribeEvent: () => () => {},
      usePersistCache: (_pluginId, _key, initialValue) => [initialValue, vi.fn()] as const,
      useSharedCache: (_pluginId, _key, initialValue) => [initialValue, vi.fn()] as const,
      useQuery: () => ({
        data: undefined,
        error: undefined,
        isLoading: false,
        isFetching: false,
        refresh: vi.fn(async () => undefined)
      }),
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
      invokeRpc: vi.fn(async () => null),
      subscribeEvent: () => () => {},
      usePersistCache: (_pluginId, _key, initialValue) => [initialValue, vi.fn()] as const,
      useSharedCache: (_pluginId, _key, initialValue) => [initialValue, vi.fn()] as const,
      useQuery: () => ({
        data: undefined,
        error: undefined,
        isLoading: false,
        isFetching: false,
        refresh: vi.fn(async () => undefined)
      }),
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

  it('exposes appLaunchpadPageSlot token accepting icon, svgIcon, or both', () => {
    expect(appLaunchpadPageSlot.id).toBe('app.launchpad.page')
    const ComponentIcon = () => null
    const PageBody = () => null
    const entries: AppLaunchpadPageSlotContribution[] = [
      { id: 'svg-only', titleKey: 'page.svg', svgIcon: '<svg viewBox="0 0 16 16"></svg>', component: PageBody },
      { id: 'icon-only', titleKey: 'page.icon', icon: ComponentIcon, component: PageBody },
      {
        id: 'both',
        titleKey: 'page.both',
        icon: ComponentIcon,
        svgIcon: './icon.svg',
        component: PageBody
      }
    ]
    expect(entries.map((entry) => entry.id)).toEqual(['svg-only', 'icon-only', 'both'])
  })
})

describe('defineEvent and BoundPluginScope isolation', () => {
  it('validates defineEvent tokens and rejects forged plain objects', () => {
    const token = defineEvent<{ count: number }>('fixture.alpha', 'status')
    expect(token).toEqual({ pluginId: 'fixture.alpha', event: 'status', visibility: 'private' })
    expect(Object.isFrozen(token)).toBe(true)
    expect(isDefinedPluginEvent(token)).toBe(true)
    const publicToken = defineEvent<{ count: number }>('fixture.alpha', 'publicStatus', { visibility: 'public' })
    expect(publicToken).toEqual({ pluginId: 'fixture.alpha', event: 'publicStatus', visibility: 'public' })
    expect(Object.isFrozen(publicToken)).toBe(true)
    expect(isDefinedPluginEvent(publicToken)).toBe(true)
    expect(isDefinedPluginEvent({ pluginId: 'fixture.alpha', event: 'status', visibility: 'private' })).toBe(false)
    expect(isDefinedPluginEvent({ pluginId: 'fixture.alpha', event: 'status', visibility: 'public' })).toBe(false)
    expect(() => defineEvent('Invalid_ID', 'status')).toThrow()
    expect(() => defineEvent('fixture.alpha', '   ')).toThrow()
  })

  it('binds useWindow and scoped hooks to a frozen BoundPluginScope owned by PluginScopeProvider', async () => {
    const lifetime = new AbortController()
    const notify = vi.fn()
    const alphaApi = createPluginApi({ call: vi.fn(async () => []) }, lifetime.signal, {
      agent: { sessions: { open: vi.fn(), requestDeletion: vi.fn(async () => true) } },
      files: { pickDirectory: vi.fn(async () => null) },
      window: { notify, openExternalUrl: vi.fn(async () => {}) }
    })
    const invokeRpc = vi.fn(async () => ({ ok: true }))
    const useContextKey = vi.fn()
    const subscribeEvent = vi.fn(() => () => {})
    const usePersistCacheHost = vi.fn(
      (_pluginId: string, _key: string, initial: unknown) => [initial, vi.fn()] as const
    )
    const useSharedCacheHost = vi.fn((_pluginId: string, _key: string, initial: unknown) => [initial, vi.fn()] as const)
    const useQueryHost = vi.fn(() => ({
      data: undefined,
      error: undefined,
      isLoading: false,
      isFetching: false,
      refresh: vi.fn(async () => undefined)
    }))
    const useTranslationHost = vi.fn((pluginId: string) => ({ t: (key: string) => `${pluginId}:${key}` }))

    const bridge: PluginUiHostBridge = {
      getApi: (pluginId) => (pluginId === 'fixture.alpha' ? alphaApi : undefined),
      invokeRpc,
      subscribeEvent,
      usePersistCache: usePersistCacheHost,
      useSharedCache: useSharedCacheHost,
      useQuery: useQueryHost,
      useContextKey,
      useTranslation: useTranslationHost
    }

    let boundScope: ReturnType<typeof useOptionalBoundPluginScope> = null
    let alphaWindow: ReturnType<typeof useWindow> = null
    let betaWindow: ReturnType<typeof useWindow> = null
    let outsideWindow: ReturnType<typeof useWindow> = null
    let alphaClient!: { ping(): Promise<unknown> }
    let alphaSubscribeEvent!: ReturnType<typeof usePluginEventSubscriber>
    let label = ''

    function OutsideProbe() {
      outsideWindow = useWindow()
      return null
    }

    function AlphaProbe() {
      boundScope = useOptionalBoundPluginScope()
      alphaWindow = useWindow()
      alphaClient = usePluginRpcClient()
      alphaSubscribeEvent = usePluginEventSubscriber()
      usePersistCache('draft', 'hello')
      useSharedCache('selected', 42)
      usePluginContextKey('ready', true)
      label = usePluginTranslation().t('title')
      return null
    }

    function BetaProbe() {
      betaWindow = useWindow()
      return null
    }

    renderToStaticMarkup(
      createElement(
        PluginUiHostProvider,
        { bridge },
        createElement(OutsideProbe),
        createElement(PluginScopeProvider, { pluginId: 'fixture.alpha' }, createElement(AlphaProbe)),
        createElement(PluginScopeProvider, { pluginId: 'fixture.beta' }, createElement(BetaProbe))
      )
    )

    expect(outsideWindow).toBeNull()
    expect(betaWindow).toBeNull()
    expect(alphaWindow).toBe(alphaApi.window)
    expect(Object.isFrozen(boundScope)).toBe(true)
    expect(boundScope?.pluginId).toBe('fixture.alpha')
    expect(label).toBe('fixture.alpha:title')
    expect(usePersistCacheHost).toHaveBeenCalledWith('fixture.alpha', 'draft', 'hello')
    expect(useSharedCacheHost).toHaveBeenCalledWith('fixture.alpha', 'selected', 42)
    expect(useContextKey).toHaveBeenCalledWith('plugin.fixture.alpha.ready', true)

    await alphaClient.ping()
    expect(invokeRpc).toHaveBeenCalledWith('fixture.alpha', ['ping'], undefined, undefined)

    alphaWindow?.notify({ level: 'success', title: 'Done' })
    expect(notify).toHaveBeenCalledWith({ level: 'success', title: 'Done' })

    const ownPrivateEvent = defineEvent('fixture.alpha', 'internal')
    const foreignPrivateEvent = defineEvent('fixture.beta', 'secret')
    const foreignPublicEvent = defineEvent('fixture.beta', 'ready', { visibility: 'public' })
    const forgedForeignEvent = { pluginId: 'fixture.beta', event: 'ready', visibility: 'public' }

    expect(() => boundScope!.subscribeEvent(foreignPrivateEvent, vi.fn())).toThrow()
    expect(() => boundScope!.subscribeEvent(forgedForeignEvent as never, vi.fn())).toThrow()

    boundScope!.subscribeEvent(ownPrivateEvent, vi.fn())
    boundScope!.subscribeEvent(foreignPublicEvent, vi.fn())
    expect(subscribeEvent).toHaveBeenCalledTimes(2)

    const unsubscribe = alphaSubscribeEvent(ownPrivateEvent, vi.fn())
    expect(typeof unsubscribe).toBe('function')
    expect(subscribeEvent).toHaveBeenCalledTimes(3)
    expect(subscribeEvent).toHaveBeenLastCalledWith('fixture.alpha', 'internal', expect.any(Function))
  })
})

describe('formatWorkspaceEnvironmentName', () => {
  it('strips the legacy project prefix from combined environment names', () => {
    expect(formatWorkspaceEnvironmentName('cherry-studio (cherry/worktree-f9a4e4)')).toBe('cherry/worktree-f9a4e4')
    expect(formatWorkspaceEnvironmentName('feat/sidebar-show')).toBe('feat/sidebar-show')
    expect(formatWorkspaceEnvironmentName('weird (name)')).toBe('name')
  })
})

describe('normalizePluginLocale', () => {
  it('normalizes base language and region casing', () => {
    expect(normalizePluginLocale('en-us')).toBe('en-US')
    expect(normalizePluginLocale('zh_CN')).toBe('zh-CN')
    expect(normalizePluginLocale('zh')).toBe('zh-CN')
    expect(normalizePluginLocale('ja-jp')).toBe('ja-JP')
  })

  it('does not resolve inherited object properties as locale defaults', () => {
    expect(normalizePluginLocale('constructor')).toBe('constructor')
    expect(normalizePluginLocale(' CONSTRUCTOR ')).toBe('constructor')
  })
})
