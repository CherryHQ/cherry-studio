import type { AnyContractProcedure } from '@orpc/contract'
import { renderHook } from '@testing-library/react'
import { assert, describe, expect, it, vi } from 'vitest'

import { defineEvent } from '@cherrystudio/plugin-sdk'
import { createPluginApi } from '@cherrystudio/plugin-sdk/api'
import type { DiffReviewTarget } from '@cherrystudio/protocol/ui/diff'
import { AgentSessionPluginProvider, useAgentSessionActions } from '@renderer/hooks/plugins/agentScope'
import {
  PluginScopeProvider,
  type PluginUiHostBridge,
  PluginUiHostProvider,
  useOptionalPluginUiHostBridge,
  useOptionalBoundPluginScope,
  usePersistCache,
  useSharedCache,
  usePluginContextKey,
  usePluginEventSubscriber,
  usePluginRpcClient,
  usePluginTranslation,
  useWindow
} from '@renderer/hooks/plugins/pluginScope'
import { formatWorkspaceEnvironmentName } from '@renderer/utils/agentPluginSlots'
import {
  appLaunchpadPageSlot,
  type AppLaunchpadPageSlotContribution,
  normalizePluginLocale,
  resolvePluginSvgIconSrc
} from '@renderer/utils/pluginUi'

function createBridge(): PluginUiHostBridge {
  return {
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
}

describe('host plugin slots and providers', () => {
  it('provides a default no-op openDiffReview action and preserves custom overrides', () => {
    const defaults = renderHook(useAgentSessionActions, {
      wrapper: ({ children }) => <AgentSessionPluginProvider scope={null}>{children}</AgentSessionPluginProvider>
    })
    expect(() => defaults.result.current.openDiffReview({ kind: 'turn', turnId: 'turn-1' })).not.toThrow()

    const customOpen = vi.fn<(target?: DiffReviewTarget) => void>()
    const custom = renderHook(useAgentSessionActions, {
      wrapper: ({ children }) => (
        <AgentSessionPluginProvider
          scope={{ sessionId: 's1', workspaceId: null, workspacePath: '/tmp/ws', isStreaming: false }}
          actions={{ openDiffReview: customOpen }}>
          {children}
        </AgentSessionPluginProvider>
      )
    })
    custom.result.current.openDiffReview({ kind: 'tool-call', toolCallId: 'tc-1', filePath: 'a.ts' })
    expect(customOpen).toHaveBeenCalledWith({ kind: 'tool-call', toolCallId: 'tc-1', filePath: 'a.ts' })
  })

  it('returns null from useOptionalPluginUiHostBridge outside PluginUiHostProvider and resolves bridge inside it', () => {
    const hostBridge = createBridge()
    expect(renderHook(useOptionalPluginUiHostBridge).result.current).toBeNull()
    const { result } = renderHook(useOptionalPluginUiHostBridge, {
      wrapper: ({ children }) => <PluginUiHostProvider bridge={hostBridge}>{children}</PluginUiHostProvider>
    })
    expect(result.current).toBe(hostBridge)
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

describe('BoundPluginScope isolation', () => {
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
    const bridge: PluginUiHostBridge = {
      ...createBridge(),
      getApi: (pluginId) => (pluginId === 'fixture.alpha' ? alphaApi : undefined),
      invokeRpc,
      subscribeEvent,
      useContextKey,
      useTranslation: (pluginId) => ({ t: (key) => `${pluginId}:${key}` })
    }
    const usePersistCacheHost = vi.spyOn(bridge, 'usePersistCache')
    const useSharedCacheHost = vi.spyOn(bridge, 'useSharedCache')
    const outside = renderHook(useWindow, {
      wrapper: ({ children }) => <PluginUiHostProvider bridge={bridge}>{children}</PluginUiHostProvider>
    })
    const beta = renderHook(useWindow, {
      wrapper: ({ children }) => (
        <PluginUiHostProvider bridge={bridge}>
          <PluginScopeProvider pluginId="fixture.beta">{children}</PluginScopeProvider>
        </PluginUiHostProvider>
      )
    })
    const { result } = renderHook(
      () => {
        usePersistCache('draft', 'hello')
        useSharedCache('selected', 42)
        usePluginContextKey('ready', true)
        return {
          boundScope: useOptionalBoundPluginScope(),
          alphaWindow: useWindow(),
          alphaClient: usePluginRpcClient<{ ping: AnyContractProcedure }>(),
          alphaSubscribeEvent: usePluginEventSubscriber(),
          label: usePluginTranslation().t('title')
        }
      },
      {
        wrapper: ({ children }) => (
          <PluginUiHostProvider bridge={bridge}>
            <PluginScopeProvider pluginId="fixture.alpha">{children}</PluginScopeProvider>
          </PluginUiHostProvider>
        )
      }
    )

    const { boundScope, alphaWindow, alphaClient, alphaSubscribeEvent, label } = result.current
    expect(outside.result.current).toBeNull()
    expect(beta.result.current).toBeNull()
    expect(alphaWindow).toBe(alphaApi.window)
    expect(Object.isFrozen(boundScope)).toBe(true)
    assert.isNotNull(boundScope)
    expect(boundScope.pluginId).toBe('fixture.alpha')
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

    expect(() => boundScope.subscribeEvent(foreignPrivateEvent, vi.fn())).toThrow()
    expect(() => boundScope.subscribeEvent(forgedForeignEvent as never, vi.fn())).toThrow()

    boundScope.subscribeEvent(ownPrivateEvent, vi.fn())
    boundScope.subscribeEvent(foreignPublicEvent, vi.fn())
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
