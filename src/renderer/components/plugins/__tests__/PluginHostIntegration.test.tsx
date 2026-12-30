import { versionControlPlugin, versionControlPublication } from '@test-helpers/renderer/versionControl'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import i18n, { createInstance } from 'i18next'
import { Activity, Component, memo, type ReactNode, useCallback, useMemo, useState } from 'react'
import { I18nextProvider } from 'react-i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { defineEvent, PluginError, type PluginDescriptorSummary, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { AgentSessionScope } from '@cherrystudio/protocol/domain/agent-session'
import type { VcsEnvironment } from '@cherrystudio/protocol/domain/version-control'
import { RightPanelProvider, RightPanelViewport, useRightPanelActions } from '@renderer/components/chat/panes/Shell'
import { CommandContextKeyProvider } from '@renderer/components/command/CommandContextKeyProvider'
import { useCommandContextSnapshot } from '@renderer/hooks/command'
import { AgentSessionPluginProvider, useAgentSessionActions } from '@renderer/hooks/plugins/agentScope'
import {
  PluginScopeProvider,
  getPluginContextKey,
  usePluginContextKey,
  useAgent,
  useWorkspace,
  usePluginApi,
  usePluginEvent,
  usePluginRpcClient,
  usePluginTranslation,
  useWindow
} from '@renderer/hooks/plugins/pluginScope'
import { TabIdContext, TabsContext, type TabsContextValue } from '@renderer/hooks/tab'
import { ipcApi } from '@renderer/ipc'
import { parseUiManifest } from '@renderer/services/plugins/pluginManifest'
import {
  attachPluginI18nBridge,
  UiPluginRegistry,
  uiPluginRegistry,
  usePluginI18nBundleVersion
} from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import * as websiteService from '@renderer/services/website'
import {
  agentDiffSourcePoint,
  agentRightPanelSlot,
  agentSessionDetailsSlot,
  agentSessionHeaderSlot,
  agentSessionSidebarBadgeSlot,
  agentWorkspaceSourceSlot
} from '@renderer/utils/agentPluginSlots'
import { appLaunchpadPageSlot, defineUiPlugin, getPluginI18nNamespace } from '@renderer/utils/pluginUi'

import { useAgentOverviewSlots } from '../AgentOverviewSlots'
import {
  AgentSessionSidebarBadgeSlots,
  useAgentSessionSidebarBadgeContributions
} from '../AgentSessionSidebarBadgeSlots'
import { CherryPluginUiHostProvider } from '../CherryPluginUiHostProvider'
import { PluginAppPage } from '../PluginAppPage'
import { PluginIcon, PluginPageTabIcon } from '../PluginIcon'
import { buildPluginPageUrl } from '../pluginPageRoute'
import { usePluginRightPanelCapabilities } from '../usePluginRightPanelCapabilities'

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    TooltipSurface: ({ children }: { children?: ReactNode }) => <>{children}</>
  }
})

function OverviewSlots({ registry }: { registry: UiPluginRegistry }) {
  const slots = useAgentOverviewSlots((_title, body) => body, registry)
  return slots.map((slot) => slot.content)
}

describe('Renderer plugin host bridges', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('shares the activation API with scoped React consumers without a chat provider', () => {
    let fromSetup!: NonNullable<ReturnType<typeof usePluginApi>>
    const id = 'fixture.api'
    const registration = uiPluginRegistry.registerPlugin(
      defineUiPlugin({
        id,
        setup(ctx) {
          fromSetup = ctx.api
        }
      })
    )
    const request = vi.spyOn(ipcApi, 'request').mockResolvedValue('/repo')
    function Panel() {
      const api = usePluginApi()
      const workspace = useWorkspace()
      const agent = useAgent()
      if (!api || agent !== fromSetup.agent || workspace !== fromSetup.workspace) return null
      return (
        <button type="button" onClick={() => void api.files.pickDirectory()}>
          Pick
        </button>
      )
    }
    const view = render(
      <CherryPluginUiHostProvider>
        <PluginScopeProvider pluginId={id}>
          <Panel />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Pick' }))
      expect(request).toHaveBeenCalledWith('file.select_folder', {})
    } finally {
      view.unmount()
      registration.dispose()
    }
  })

  it('updates memoized usePluginApi and useWindow consumers when activation renews or disables', async () => {
    vi.spyOn(ipcApi, 'request').mockResolvedValue([])
    const id = 'fixture.reactive-api'
    const registration = uiPluginRegistry.registerPlugin(
      defineUiPlugin({
        id,
        setup() {}
      }),
      { enabled: false }
    )
    let latestApi: ReturnType<typeof usePluginApi> = null
    let latestWindow: ReturnType<typeof useWindow> = null
    const MemoProbe = memo(function MemoProbe() {
      latestApi = usePluginApi()
      latestWindow = useWindow()
      return null
    })

    const view = render(
      <CherryPluginUiHostProvider>
        <PluginScopeProvider pluginId={id}>
          <MemoProbe />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )
    try {
      expect(latestApi).toBeNull()
      expect(latestWindow).toBeNull()

      await act(async () => {
        await uiPluginRegistry.sync({ id, installState: 'installed-enabled', generation: 1, revision: 1 })
      })
      const firstApi = uiPluginRegistry.getApi(id)!
      expect(latestApi).toBe(firstApi)
      expect(latestWindow).toBe(firstApi.window)

      await act(async () => {
        await uiPluginRegistry.sync({ id, installState: 'installed-enabled', generation: 2, revision: 2 })
      })
      const secondApi = uiPluginRegistry.getApi(id)!
      expect(secondApi).not.toBe(firstApi)
      expect(latestApi).toBe(secondApi)
      expect(latestWindow).toBe(secondApi.window)

      await act(async () => {
        await uiPluginRegistry.sync({ id, installState: 'installed-disabled', generation: 2, revision: 3 })
      })
      expect(latestApi).toBeNull()
      expect(latestWindow).toBeNull()
    } finally {
      view.unmount()
      registration.dispose()
    }
  })

  it('keeps AgentSessionPluginProvider context value referentially stable across inline action wrapper objects', () => {
    const seenActions: ReturnType<typeof useAgentSessionActions>[] = []
    const Consumer = memo(function Consumer() {
      seenActions.push(useAgentSessionActions())
      return null
    })
    const openRightPanel = vi.fn()
    const scope: AgentSessionScope = {
      sessionId: 'session-1',
      workspaceId: 'w',
      workspacePath: '/repo',
      isStreaming: false
    }
    const view = render(
      <AgentSessionPluginProvider scope={scope} actions={{ openRightPanel }}>
        <Consumer />
      </AgentSessionPluginProvider>
    )
    try {
      view.rerender(
        <AgentSessionPluginProvider scope={scope} actions={{ openRightPanel }}>
          <Consumer />
        </AgentSessionPluginProvider>
      )
      expect(seenActions).toHaveLength(1)
    } finally {
      view.unmount()
    }
  })

  it('replaces a package once and ignores earlier removals after a same-ID reinstall', async () => {
    const registry = new UiPluginRegistry()
    const id = 'fixture.revision'
    const enabled = { id, installState: 'installed-enabled' }
    const removed = { id, installState: 'uninstalled' }
    const data = {
      id,
      engines: { cherry: 1 },
      execution: 'data',
      contributes: { settings: { titleKey: 'original', schema: [] } }
    }
    vi.spyOn(ipcApi, 'request').mockResolvedValue(data)
    await registry.sync({ ...enabled, revision: 1 })
    await registry.sync({ ...removed, revision: 2 })
    await registry.sync({ ...enabled, revision: 3 })
    await registry.sync({ ...removed, revision: 2 })
    expect(registry.isEnabled(id)).toBe(true)
    const seen: string[] = []
    const stop = registry.subscribe(() => seen.push(registry.getSettingsPage(id)?.contribution.titleKey ?? 'missing'))
    vi.mocked(ipcApi.request).mockResolvedValue({
      ...data,
      contributes: { settings: { titleKey: 'updated', schema: [] } }
    })
    await registry.sync({ ...enabled, revision: 4 })
    expect(seen).toEqual(['updated'])
    stop()
    registry.releaseInstallations()
  })

  it('never restores stale manifest reads and isolates installed webviews on hide', async () => {
    const registry = new UiPluginRegistry()
    const id = 'fixture.isolated'
    const summary = { id, installState: 'installed-enabled' }
    const data = {
      id,
      execution: 'sandboxed-ui',
      engines: { cherry: 1 },
      contributes: {
        panels: [
          {
            id: 'report',
            title: 'Report',
            view: { mode: 'webview', entry: '<b>hello</b><script>test()</script><img src="https://example.org" />' }
          }
        ]
      }
    }
    expect(() => parseUiManifest({ ...data, execution: 'declarative' })).toThrow()
    const pending = Promise.withResolvers<unknown>()
    vi.spyOn(ipcApi, 'request').mockResolvedValue(data).mockReturnValueOnce(pending.promise)
    const loading = registry.sync(summary)
    await registry.sync({ id, installState: 'installed-disabled' })
    pending.resolve(data)
    await loading
    await registry.sync(summary, true)
    expect(registry.isRegistered(id)).toBe(false)
    await registry.sync(summary)
    const scope = { sessionId: 'one', workspaceId: 'ws', workspacePath: '/ws', isStreaming: false }
    function Close() {
      const actions = useRightPanelActions()
      return (
        <button type="button" onClick={() => actions.close()}>
          close
        </button>
      )
    }
    function Harness() {
      const capabilities = usePluginRightPanelCapabilities<AgentSessionScope>((s) => s, registry)
      return (
        <RightPanelProvider scope={scope} capabilities={capabilities} defaultOpen>
          <Close />
          <RightPanelViewport />
        </RightPanelProvider>
      )
    }
    render(<Harness />)
    const frame = screen.getByTitle('plugin.fixture.isolated.report')
    expect(frame).toHaveAttribute('sandbox', '')
    expect(frame.getAttribute('srcdoc')).toContain('<b>hello</b>')
    expect(frame.getAttribute('srcdoc')).not.toMatch(/<script|<img|example.org/)
    expect(frame.getAttribute('srcdoc')).toContain("default-src 'none'")
    fireEvent.click(screen.getByText('close'))
    expect(frame).not.toBeInTheDocument()
    act(() => registry.releaseInstallations())
    expect(registry.isRegistered(id)).toBe(false)
  })

  it('isolates scoped useWindow/useAgent capabilities per plugin, revokes on disable, and enforces defineEvent tokens', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const infoSpy = vi.spyOn(toast, 'info').mockImplementation(() => '')
    vi.spyOn(websiteService, 'openExternalWebsite').mockResolvedValue(undefined)
    const eventHandlers = new Set<
      (payload: { pluginId: string; event: string; visibility?: 'private' | 'public'; payload: unknown }) => void
    >()
    vi.spyOn(ipcApi, 'on').mockImplementation((channel, handler) => {
      if (channel === 'plugin.event') {
        const typed = handler as (payload: {
          pluginId: string
          event: string
          visibility?: 'private' | 'public'
          payload: unknown
        }) => void
        eventHandlers.add(typed)
        return () => eventHandlers.delete(typed)
      }
      return () => {}
    })
    const requestSpy = vi.spyOn(ipcApi, 'request').mockImplementation(async (route, input) => {
      if (route === 'plugin.host.call') {
        const payload = input as { path: string[] }
        if (payload.path.join('.') === 'agent.turns.submit') return { ok: true, data: true }
      }
      if (route === 'plugin.list') return []
      return { ok: false, error: { code: PluginErrorCode.NOT_FOUND, message: 'unknown' } }
    })

    const regAlpha = uiPluginRegistry.registerPlugin(defineUiPlugin({ id: 'fixture.alpha', setup() {} }))
    const betaEvent = defineEvent<{ count: number }>('fixture.beta', 'ping', { visibility: 'public' })
    const privateBetaEvent = defineEvent<{ count: number }>('fixture.beta', 'secret')
    const fabricatedBetaPublicToken = defineEvent<{ count: number }>('fixture.beta', 'secret', { visibility: 'public' })
    let alphaWindow: ReturnType<typeof useWindow> = null
    let alphaAgent: ReturnType<typeof useAgent> = null
    let betaWindow: ReturnType<typeof useWindow> = null
    let betaAgent: ReturnType<typeof useAgent> = null
    const receivedBetaEvents: number[] = []
    const receivedFabricatedSecretEvents: number[] = []
    let capturedBoundaryError: unknown = null
    let capturedPrivateBoundaryError: unknown = null

    class EventErrorBoundary extends Component<{ readonly children: ReactNode }, { readonly hasError: boolean }> {
      override state = { hasError: false }
      static getDerivedStateFromError(err: unknown) {
        capturedBoundaryError = err
        return { hasError: true }
      }
      override render() {
        return this.state.hasError ? <span data-testid="forged-event-rejected" /> : this.props.children
      }
    }

    class PrivateEventErrorBoundary extends Component<
      { readonly children: ReactNode },
      { readonly hasError: boolean }
    > {
      override state = { hasError: false }
      static getDerivedStateFromError(err: unknown) {
        capturedPrivateBoundaryError = err
        return { hasError: true }
      }
      override render() {
        return this.state.hasError ? <span data-testid="private-cross-event-rejected" /> : this.props.children
      }
    }

    function AlphaPanel() {
      alphaWindow = useWindow()
      alphaAgent = useAgent()
      const handleBetaPing = useCallback((payload: { count: number }) => {
        receivedBetaEvents.push(payload.count)
      }, [])
      const handleFabricatedSecret = useCallback((payload: { count: number }) => {
        receivedFabricatedSecretEvents.push(payload.count)
      }, [])
      usePluginEvent(betaEvent, handleBetaPing)
      usePluginEvent(fabricatedBetaPublicToken, handleFabricatedSecret)
      return null
    }

    function BetaDisabledPanel() {
      betaWindow = useWindow()
      betaAgent = useAgent()
      return null
    }

    function ForgedEventSubscriber() {
      const noop = useCallback(() => {}, [])
      usePluginEvent({ pluginId: 'fixture.beta', event: 'ping', visibility: 'public' }, noop)
      return null
    }

    function PrivateCrossEventSubscriber() {
      const noop = useCallback(() => {}, [])
      usePluginEvent(privateBetaEvent, noop)
      return null
    }

    const view = render(
      <CherryPluginUiHostProvider>
        <PluginScopeProvider pluginId="fixture.alpha">
          <AlphaPanel />
          <EventErrorBoundary>
            <ForgedEventSubscriber />
          </EventErrorBoundary>
          <PrivateEventErrorBoundary>
            <PrivateCrossEventSubscriber />
          </PrivateEventErrorBoundary>
        </PluginScopeProvider>
        <PluginScopeProvider pluginId="fixture.beta">
          <BetaDisabledPanel />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )

    try {
      expect(alphaWindow).not.toBeNull()
      expect(alphaAgent).not.toBeNull()
      expect(betaWindow).toBeNull()
      expect(betaAgent).toBeNull()

      expect(screen.getByTestId('forged-event-rejected')).toBeInTheDocument()
      expect(capturedBoundaryError).toBeInstanceOf(PluginError)
      expect((capturedBoundaryError as PluginError).code).toBe(PluginErrorCode.PERMISSION_DENIED)
      expect(screen.getByTestId('private-cross-event-rejected')).toBeInTheDocument()
      expect(capturedPrivateBoundaryError).toBeInstanceOf(PluginError)
      expect((capturedPrivateBoundaryError as PluginError).code).toBe(PluginErrorCode.PERMISSION_DENIED)

      alphaWindow!.notify({ level: 'info', title: 'Scoped toast' })
      expect(infoSpy).toHaveBeenCalledWith({ title: 'Scoped toast', description: undefined })

      const accepted = await alphaAgent!.turns.submit('sess-a', 'Run check')
      expect(accepted).toBe(true)
      expect(requestSpy).toHaveBeenCalledWith(
        'plugin.host.call',
        expect.objectContaining({
          caller: { kind: 'plugin', pluginId: 'fixture.alpha', generation: expect.any(Number) },
          path: ['agent', 'turns', 'submit'],
          input: { sessionId: 'sess-a', text: 'Run check' }
        })
      )

      act(() => {
        for (const handler of eventHandlers) {
          handler({ pluginId: 'fixture.beta', event: 'secret', visibility: 'private', payload: { count: 99 } })
          handler({ pluginId: 'fixture.beta', event: 'secret', payload: { count: 100 } })
          handler({ pluginId: 'fixture.beta', event: 'ping', visibility: 'private', payload: { count: 101 } })
          handler({ pluginId: 'fixture.beta', event: 'ping', visibility: 'public', payload: { count: 7 } })
        }
      })
      expect(receivedFabricatedSecretEvents).toEqual([])
      expect(receivedBetaEvents).toEqual([7])

      const capturedWindow = alphaWindow!
      regAlpha.dispose()
      expect(() => capturedWindow.notify({ level: 'info', title: 'Stale' })).toThrowError(
        expect.objectContaining({ code: PluginErrorCode.UNAVAILABLE })
      )
      await expect(capturedWindow.openExternalUrl('https://example.org/')).rejects.toMatchObject({
        code: PluginErrorCode.UNAVAILABLE
      })
    } finally {
      view.unmount()
      regAlpha.dispose()
      errorSpy.mockRestore()
    }
  })

  it('bridges plugin right-panel slots into RightPanelProvider and isolates render crashes in ErrorBoundary', () => {
    const registry = new UiPluginRegistry()
    const scope: AgentSessionScope = {
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      workspacePath: '/workspace',
      isStreaming: false
    }

    function ThrowingPanel(): ReactNode {
      throw new Error('plugin render crash')
    }

    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.crashy',
        setup(ctx) {
          ctx.slots.register(agentRightPanelSlot, {
            id: 'fixture.crashy.panel',
            resolve: (s) => ({
              instanceKey: `crashy:${s.sessionId}`,
              title: 'Crashy Panel',
              readiness: 'ready',
              headerMode: 'content'
            }),
            component: ThrowingPanel
          })
        }
      })
    )

    function Harness() {
      const capabilities = usePluginRightPanelCapabilities<AgentSessionScope>((s) => s, registry)
      return (
        <CherryPluginUiHostProvider>
          <AgentSessionPluginProvider scope={scope}>
            <RightPanelProvider
              capabilities={capabilities}
              scope={scope}
              defaultPanelId="fixture.crashy.panel"
              defaultOpen>
              <div data-testid="host-sibling">Host stays alive</div>
              <RightPanelViewport />
            </RightPanelProvider>
          </AgentSessionPluginProvider>
        </CherryPluginUiHostProvider>
      )
    }

    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    render(<Harness />)
    consoleErrorSpy.mockRestore()

    expect(screen.getByTestId('host-sibling')).toBeInTheDocument()
    expect(screen.getByText('plugin render crash')).toBeInTheDocument()
  })

  it('scopes usePluginContextKey under plugin.<pluginId>.<key> in CommandContextKeyProvider and cleans up on unmount', () => {
    const expectedKey = getPluginContextKey('fixture.alpha', 'hasItems')
    expect(expectedKey).toBe('plugin.fixture.alpha.hasItems')

    function ContextWriter({ active }: { active: boolean }) {
      usePluginContextKey('hasItems', active)
      return null
    }

    function ContextReader() {
      const snapshot = useCommandContextSnapshot()
      return <div data-testid="ctx-val">{String(snapshot.get(expectedKey))}</div>
    }

    const { rerender } = render(
      <CommandContextKeyProvider>
        <CherryPluginUiHostProvider>
          <PluginScopeProvider pluginId="fixture.alpha">
            <ContextWriter active />
          </PluginScopeProvider>
          <ContextReader />
        </CherryPluginUiHostProvider>
      </CommandContextKeyProvider>
    )

    expect(screen.getByTestId('ctx-val')).toHaveTextContent('true')

    rerender(
      <CommandContextKeyProvider>
        <CherryPluginUiHostProvider>
          <ContextReader />
        </CherryPluginUiHostProvider>
      </CommandContextKeyProvider>
    )

    expect(screen.getByTestId('ctx-val')).toHaveTextContent('undefined')
  })

  it('invokes plugin.rpc.call via oRPC Proxy client and propagates domain PluginError codes', async ({
    onTestFinished
  }) => {
    const registry = new UiPluginRegistry()
    const registration = registry.registerPlugin(defineUiPlugin({ id: 'fixture.alpha', setup() {} }))
    onTestFinished(() => registration.dispose())
    const requestSpy = vi.spyOn(ipcApi, 'request').mockImplementation(async (route: any, input: any) => {
      if (route === 'plugin.rpc.call' && input.path.join('.') === 'status.get') {
        return { ok: true, data: { label: 'ready' } }
      }
      if (route === 'plugin.rpc.call' && input.path.join('.') === 'status.fail') {
        return {
          ok: false,
          error: { code: 'DEMO_NOT_READY', message: 'Not ready', outcome: 'response-received' }
        }
      }
      if (route === 'plugin.rpc.cancel') {
        return { cancelled: true }
      }
      return { ok: false, error: { code: PluginErrorCode.NOT_FOUND, message: 'unknown' } }
    })

    let capturedResult = ''
    let capturedErrorCode = ''

    function RpcConsumer() {
      const client = usePluginRpcClient() as unknown as {
        status: {
          get(input: { root: string }): Promise<{ label: string }>
          fail(input: { root: string }): Promise<void>
        }
      }
      return (
        <button
          type="button"
          onClick={async () => {
            const ok = await client.status.get({ root: '/workspace' })
            capturedResult = ok.label
            try {
              await client.status.fail({ root: '/tmp' })
            } catch (err: any) {
              capturedErrorCode = err.code
            }
          }}>
          Run RPC
        </button>
      )
    }

    render(
      <CommandContextKeyProvider>
        <CherryPluginUiHostProvider registry={registry}>
          <PluginScopeProvider pluginId="fixture.alpha">
            <RpcConsumer />
          </PluginScopeProvider>
        </CherryPluginUiHostProvider>
      </CommandContextKeyProvider>
    )

    await act(async () => {
      fireEvent.click(screen.getByText('Run RPC'))
    })

    await waitFor(() => {
      expect(capturedResult).toBe('ready')
      expect(capturedErrorCode).toBe('DEMO_NOT_READY')
    })
    expect(requestSpy).toHaveBeenCalledWith(
      'plugin.rpc.call',
      expect.objectContaining({ pluginId: 'fixture.alpha', path: ['status', 'get'], input: { root: '/workspace' } })
    )
  })

  it('isolates plugin i18n into plugin:<id> namespace, lazy-loads locales on language change, never overwrites host translation, and cleans up on disable', async () => {
    const testI18n = createInstance()
    await testI18n.init({
      lng: 'en-US',
      fallbackLng: 'en-US',
      load: 'currentOnly',
      keySeparator: false,
      initImmediate: false,
      resources: {
        'en-US': { translation: { 'common.save': 'Host Save', 'shared.only': 'From Host' } },
        'zh-CN': { translation: { 'common.save': '宿主保存', 'shared.only': '来自宿主' } }
      }
    })

    const zhLoader = vi.fn(async () => ({
      default: { 'panel.title': '示例面板', 'common.save': '插件保存' }
    }))
    const jaLoader = vi.fn(async () => ({ 'panel.title': 'サンプル' }))

    const registry = new UiPluginRegistry()
    const bridgeDisposable = attachPluginI18nBridge(registry, testI18n)

    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.alpha',
        setup(ctx) {
          ctx.i18n.registerLoaders({
            'en-us': async () => ({ 'panel.title': 'Demo Panel', 'common.save': 'Plugin Save' }),
            'zh-cn': zhLoader,
            'ja-jp': jaLoader
          })
        }
      })
    )

    const ns = [getPluginI18nNamespace('fixture.alpha'), 'translation']
    await waitFor(() => {
      expect(testI18n.t('panel.title', { ns })).toBe('Demo Panel')
    })
    expect(testI18n.t('common.save', { ns: 'translation' })).toBe('Host Save')
    expect(testI18n.t('common.save', { ns })).toBe('Plugin Save')
    expect(testI18n.t('shared.only', { ns })).toBe('From Host')
    expect(zhLoader).not.toHaveBeenCalled()
    expect(jaLoader).not.toHaveBeenCalled()

    await testI18n.changeLanguage('zh-CN')
    await waitFor(() => {
      expect(testI18n.t('panel.title', { ns })).toBe('示例面板')
    })
    expect(zhLoader).toHaveBeenCalledTimes(1)
    expect(jaLoader).not.toHaveBeenCalled()
    expect(testI18n.t('common.save', { ns: 'translation' })).toBe('宿主保存')

    registry.disablePlugin('fixture.alpha')
    expect(testI18n.hasResourceBundle('en-US', getPluginI18nNamespace('fixture.alpha'))).toBe(false)
    expect(testI18n.hasResourceBundle('zh-CN', getPluginI18nNamespace('fixture.alpha'))).toBe(false)
    bridgeDisposable.dispose()
  })

  it('preserves mounted plugin right-panel local state when toSessionScope updates', () => {
    const registry = new UiPluginRegistry()
    function StatefulPanel({ scope }: { readonly scope: AgentSessionScope }) {
      const [count, setCount] = useState(0)
      return (
        <div>
          <span data-testid="streaming-flag">{String(scope.isStreaming)}</span>
          <span data-testid="local-count">{count}</span>
          <button type="button" onClick={() => setCount((c) => c + 1)}>
            inc
          </button>
        </div>
      )
    }

    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.stateful',
        setup(ctx) {
          ctx.slots.register(agentRightPanelSlot, {
            id: 'fixture.stateful.panel',
            resolve: (s) => ({
              instanceKey: `stateful:${s.sessionId}`,
              title: 'Stateful Panel',
              readiness: 'ready',
              headerMode: 'content'
            }),
            component: StatefulPanel
          })
        }
      })
    )

    function Harness({ streaming }: { readonly streaming: boolean }) {
      const scope: AgentSessionScope = {
        sessionId: 'sess-1',
        workspaceId: 'ws-1',
        workspacePath: '/workspace',
        isStreaming: streaming
      }
      const capabilities = usePluginRightPanelCapabilities<AgentSessionScope>(
        (s) => ({ ...s, isStreaming: streaming }),
        registry
      )
      return (
        <CherryPluginUiHostProvider>
          <AgentSessionPluginProvider scope={scope}>
            <RightPanelProvider
              capabilities={capabilities}
              scope={scope}
              defaultPanelId="fixture.stateful.panel"
              defaultOpen>
              <RightPanelViewport />
            </RightPanelProvider>
          </AgentSessionPluginProvider>
        </CherryPluginUiHostProvider>
      )
    }

    const { rerender } = render(<Harness streaming={false} />)
    fireEvent.click(screen.getByText('inc'))
    expect(screen.getByTestId('local-count')).toHaveTextContent('1')
    expect(screen.getByTestId('streaming-flag')).toHaveTextContent('false')

    rerender(<Harness streaming />)
    expect(screen.getByTestId('local-count')).toHaveTextContent('1')
    expect(screen.getByTestId('streaming-flag')).toHaveTextContent('true')
  })

  it('titles a plugin right panel from its translated titleKey when resolve omits a title', async () => {
    const pluginId = 'fixture.titled'
    const registry = new UiPluginRegistry()
    const bridgeDisposable = attachPluginI18nBridge(registry, i18n)
    const scope: AgentSessionScope = {
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      workspacePath: '/workspace',
      isStreaming: false
    }

    registry.registerPlugin(
      defineUiPlugin({
        id: pluginId,
        setup(ctx) {
          ctx.i18n.registerLoaders({ 'en-us': async () => ({ 'panel.diff.title': 'Translated Changes' }) })
          ctx.slots.register(agentRightPanelSlot, {
            id: 'fixture.titled.panel',
            titleKey: 'panel.diff.title',
            resolve: (s) => ({ instanceKey: `titled:${s.sessionId}`, readiness: 'ready' }),
            component: () => <div>panel body</div>
          })
        }
      })
    )

    function Harness() {
      const capabilities = usePluginRightPanelCapabilities<AgentSessionScope>((s) => s, registry)
      return (
        <I18nextProvider i18n={i18n}>
          <CherryPluginUiHostProvider>
            <RightPanelProvider
              capabilities={capabilities}
              scope={scope}
              defaultPanelId="fixture.titled.panel"
              defaultOpen>
              <RightPanelViewport />
            </RightPanelProvider>
          </CherryPluginUiHostProvider>
        </I18nextProvider>
      )
    }

    render(<Harness />)

    expect(await screen.findByText('Translated Changes')).toBeInTheDocument()
    registry.disablePlugin(pluginId)
    bridgeDisposable.dispose()
  })

  it('refreshes a memoized plugin title after hidden language changes, bundle edits and removal', async () => {
    const testI18n = createInstance()
    const pluginId = 'fixture.title'
    const ns = getPluginI18nNamespace(pluginId)
    await testI18n.init({
      lng: 'en-US',
      fallbackLng: 'en-US',
      resources: { 'en-US': { [ns]: { title: 'Changes' } }, 'zh-CN': { [ns]: { title: '更改' } } }
    })
    function Title() {
      const version = usePluginI18nBundleVersion(pluginId, testI18n)
      const title = useMemo(() => {
        version
        return testI18n.t('title', { ns })
      }, [version])
      return <h2>{title}</h2>
    }
    const panel = (mode: 'visible' | 'hidden') => (
      <Activity mode={mode}>
        <Title />
      </Activity>
    )
    const view = render(panel('visible'))
    expect(screen.getByRole('heading')).toHaveTextContent('Changes')

    view.rerender(panel('hidden'))
    await act(() => testI18n.changeLanguage('zh-CN'))
    view.rerender(panel('visible'))
    expect(screen.getByRole('heading')).toHaveTextContent('更改')

    view.rerender(panel('hidden'))
    testI18n.addResourceBundle('zh-CN', ns, { title: '变更' }, true, true)
    view.rerender(panel('visible'))
    expect(screen.getByRole('heading')).toHaveTextContent('变更')

    view.rerender(panel('hidden'))
    testI18n.removeResourceBundle('zh-CN', ns)
    view.rerender(panel('visible'))
    expect(screen.getByRole('heading')).toHaveTextContent('Changes')
  })

  it('refreshes mounted plugin translations on lazy bundle arrival and falls back to host keys', async () => {
    const pluginId = 'fixture.lazy.i18n'
    const registry = new UiPluginRegistry()
    const bridgeDisposable = attachPluginI18nBridge(registry, i18n)

    let resolveBundle!: (bundle: Record<string, string>) => void
    const deferredBundle = new Promise<Record<string, string>>((resolve) => {
      resolveBundle = resolve
    })

    registry.registerPlugin(
      defineUiPlugin({
        id: pluginId,
        setup(ctx) {
          ctx.i18n.registerLoaders({
            'en-us': () => deferredBundle
          })
        }
      })
    )

    function PluginTextView() {
      const { t } = usePluginTranslation()
      return (
        <div>
          <span data-testid="plugin-key">{t('panel.greeting')}</span>
          <span data-testid="host-fallback">{t('common.cancel')}</span>
        </div>
      )
    }

    render(
      <I18nextProvider i18n={i18n}>
        <CherryPluginUiHostProvider>
          <PluginScopeProvider pluginId={pluginId}>
            <PluginTextView />
          </PluginScopeProvider>
        </CherryPluginUiHostProvider>
      </I18nextProvider>
    )

    expect(screen.getByTestId('plugin-key')).toHaveTextContent('panel.greeting')
    expect(screen.getByTestId('host-fallback')).not.toHaveTextContent('common.cancel')

    await act(async () => {
      resolveBundle({ 'panel.greeting': 'Loaded Greeting' })
      await deferredBundle
    })

    await waitFor(() => {
      expect(screen.getByTestId('plugin-key')).toHaveTextContent('Loaded Greeting')
    })

    registry.disablePlugin(pluginId)
    bridgeDisposable.dispose()
  })

  it('rolls back setup i18n on disable while preserving static resources and cancels in-flight retired loaders across disable and bridge dispose', async () => {
    const testI18n = createInstance()
    await testI18n.init({
      lng: 'en-US',
      fallbackLng: 'en-US',
      load: 'currentOnly',
      keySeparator: false,
      initImmediate: false
    })

    let resolveZh!: (bundle: Record<string, string>) => void
    const deferredZh = new Promise<Record<string, string>>((resolve) => {
      resolveZh = resolve
    })

    const registry = new UiPluginRegistry()
    const bridgeDisposable = attachPluginI18nBridge(registry, testI18n)

    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.mixed',
        i18n: { resources: { 'en-us': { 'plugin.title': 'Static Title' } } },
        setup(ctx) {
          ctx.i18n.registerResources({
            'en-us': { 'panel.dynamic': 'Dynamic Panel' },
            'fr-fr': { 'panel.dynamic': 'Panneau' }
          })
          ctx.i18n.registerLoaders({ 'zh-cn': () => deferredZh })
        }
      })
    )

    const ns = getPluginI18nNamespace('fixture.mixed')
    expect(testI18n.t('plugin.title', { ns })).toBe('Static Title')
    expect(testI18n.t('panel.dynamic', { ns })).toBe('Dynamic Panel')
    expect(testI18n.hasResourceBundle('fr-FR', ns)).toBe(true)

    await testI18n.changeLanguage('zh-CN')
    registry.disablePlugin('fixture.mixed')

    await act(async () => {
      resolveZh({ 'panel.dynamic': 'Stale Zh' })
      await deferredZh
    })

    expect(testI18n.hasResourceBundle('fr-FR', ns)).toBe(false)
    expect(testI18n.hasResourceBundle('zh-CN', ns)).toBe(false)
    expect(testI18n.getResourceBundle('en-US', ns)).toEqual({ 'plugin.title': 'Static Title' })

    let resolvePendingDispose!: (bundle: Record<string, string>) => void
    const pendingDisposePromise = new Promise<Record<string, string>>((resolve) => {
      resolvePendingDispose = resolve
    })

    const pendingRegistry = new UiPluginRegistry()
    const pendingBridge = attachPluginI18nBridge(pendingRegistry, testI18n)
    pendingRegistry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.pending.dispose',
        setup(ctx) {
          ctx.i18n.registerLoaders({ 'en-us': () => pendingDisposePromise })
        }
      })
    )

    pendingBridge.dispose()
    await act(async () => {
      resolvePendingDispose({ 'panel.title': 'Should Not Inject' })
      await pendingDisposePromise
    })
    expect(testI18n.hasResourceBundle('en-US', getPluginI18nNamespace('fixture.pending.dispose'))).toBe(false)
    bridgeDisposable.dispose()
  })

  it('disposes panels that request close on hide and starts a fresh instance when reopened', () => {
    const registry = new UiPluginRegistry()
    function Panel() {
      const [clicked, setClicked] = useState(false)
      return (
        <button type="button" onClick={() => setClicked(true)}>
          {clicked ? 'changed' : 'fresh'}
        </button>
      )
    }
    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.optional',
        setup(ctx) {
          ctx.contribute(agentRightPanelSlot, {
            id: 'optional',
            whenHidden: 'close',
            component: Panel,
            resolve: () => ({ instanceKey: 'instance', title: 'Optional', readiness: 'ready', headerMode: 'content' })
          })
        }
      })
    )
    function Controls() {
      const actions = useRightPanelActions()
      return (
        <>
          <button type="button" onClick={() => actions.close()}>
            hide
          </button>
          <button type="button" onClick={() => actions.requestOpen('optional')}>
            show
          </button>
        </>
      )
    }
    function Harness() {
      const scope: AgentSessionScope = {
        sessionId: 's',
        workspaceId: 'w',
        workspacePath: '/workspace',
        isStreaming: false
      }
      const capabilities = usePluginRightPanelCapabilities<AgentSessionScope>((scope) => scope, registry)
      return (
        <RightPanelProvider capabilities={capabilities} scope={scope} defaultPanelId="optional" defaultOpen>
          <Controls />
          <RightPanelViewport />
        </RightPanelProvider>
      )
    }
    render(
      <CherryPluginUiHostProvider>
        <Harness />
      </CherryPluginUiHostProvider>
    )
    fireEvent.click(screen.getByText('fresh'))
    expect(screen.getByText('changed')).toBeInTheDocument()
    fireEvent.click(screen.getByText('hide'))
    expect(screen.queryByText('changed')).toBeNull()
    fireEvent.click(screen.getByText('show'))
    expect(screen.getByText('fresh')).toBeInTheDocument()
  })

  it('isolates throwing right-panel resolve() without breaking sibling plugin panels and updates reactively when scope.isStreaming flips', () => {
    const registry = new UiPluginRegistry()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    function StreamingPanel({ scope }: { readonly scope: AgentSessionScope }) {
      const [clicks, setClicks] = useState(0)
      return (
        <div>
          <span data-testid="streaming-state">{scope.isStreaming ? 'streaming' : 'idle'}</span>
          <span data-testid="panel-clicks">{clicks}</span>
          <button type="button" onClick={() => setClicks((c) => c + 1)}>
            bump
          </button>
        </div>
      )
    }

    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.throwing.resolver',
        setup(ctx) {
          ctx.slots.register(agentRightPanelSlot, {
            id: 'fixture.throwing.panel',
            order: 10,
            resolve: () => {
              throw new Error('resolve crashed')
            },
            component: () => <div>Should Never Render</div>
          })
        }
      })
    )
    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.healthy.panel',
        setup(ctx) {
          ctx.slots.register(agentRightPanelSlot, {
            id: 'fixture.healthy.panel',
            order: 20,
            resolve: (s) => ({
              instanceKey: `healthy:${s.sessionId}`,
              title: s.isStreaming ? 'Streaming Ready' : 'Idle Standby',
              readiness: s.isStreaming ? 'ready' : 'pending',
              headerMode: 'content'
            }),
            component: StreamingPanel
          })
          ctx.slots.register(agentRightPanelSlot, {
            id: 'fixture.live-only.panel',
            order: 30,
            resolve: (s) =>
              s.isStreaming
                ? {
                    instanceKey: `live-only:${s.sessionId}`,
                    title: 'Live Only',
                    readiness: 'ready',
                    headerMode: 'content'
                  }
                : null,
            component: () => <div>Live Only Content</div>
          })
        }
      })
    )

    function PanelObserver() {
      const actions = useRightPanelActions()
      return <span data-testid="live-only-resolved">{String(actions.canOpen('fixture.live-only.panel'))}</span>
    }

    function Harness({ streaming }: { readonly streaming: boolean }) {
      const scope: AgentSessionScope = {
        sessionId: 'sess-live',
        workspaceId: 'ws-1',
        workspacePath: '/workspace',
        isStreaming: streaming
      }
      const identity = useCallback((s: AgentSessionScope) => s, [])
      const capabilities = usePluginRightPanelCapabilities<AgentSessionScope>(identity, registry)
      return (
        <CherryPluginUiHostProvider>
          <AgentSessionPluginProvider scope={scope}>
            <RightPanelProvider
              capabilities={capabilities}
              scope={scope}
              defaultPanelId="fixture.healthy.panel"
              defaultOpen>
              <PanelObserver />
              <RightPanelViewport />
            </RightPanelProvider>
          </AgentSessionPluginProvider>
        </CherryPluginUiHostProvider>
      )
    }

    const { rerender } = render(<Harness streaming />)
    expect(screen.getByTestId('streaming-state')).toHaveTextContent('streaming')
    expect(screen.getByTestId('live-only-resolved')).toHaveTextContent('true')
    fireEvent.click(screen.getByText('bump'))
    expect(screen.getByTestId('panel-clicks')).toHaveTextContent('1')

    rerender(<Harness streaming={false} />)
    expect(screen.getByTestId('streaming-state')).toHaveTextContent('idle')
    expect(screen.getByTestId('live-only-resolved')).toHaveTextContent('false')
    expect(screen.getByTestId('panel-clicks')).toHaveTextContent('1')
    warnSpy.mockRestore()
  })

  it('renders OverviewSlots inside scope, isolates throwing header slots, and forwards session actions', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const registry = new UiPluginRegistry()
    const openRightPanel = vi.fn()
    const openFileInEditor = vi.fn()
    const scope: AgentSessionScope = {
      sessionId: 'sess-2',
      workspaceId: 'ws-2',
      workspacePath: '/workspace',
      isStreaming: false
    }

    function ThrowingHeader(): ReactNode {
      throw new Error('header crash')
    }

    function WorkingHeader({ scope: s }: { readonly scope: AgentSessionScope }): ReactNode {
      const actions = useAgentSessionActions()
      return (
        <div>
          <span data-testid="header-scope-session">{s.sessionId}</span>
          <button type="button" onClick={() => actions.openRightPanel('panel-a')}>
            Open Panel
          </button>
          <button type="button" onClick={() => actions.openFileInEditor('src/app.ts', 42)}>
            Open File
          </button>
        </div>
      )
    }

    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.crash-header',
        setup(ctx) {
          ctx.slots.register(agentSessionHeaderSlot, {
            id: 'crash-header',
            component: ThrowingHeader
          })
        }
      })
    )

    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.good-header',
        setup(ctx) {
          ctx.slots.register(agentSessionHeaderSlot, {
            id: 'good-header',
            component: WorkingHeader
          })
        }
      })
    )

    render(
      <CommandContextKeyProvider>
        <CherryPluginUiHostProvider>
          <AgentSessionPluginProvider scope={scope} actions={{ openRightPanel, openFileInEditor }}>
            <OverviewSlots registry={registry} />
          </AgentSessionPluginProvider>
        </CherryPluginUiHostProvider>
      </CommandContextKeyProvider>
    )

    expect(screen.getByTestId('header-scope-session')).toHaveTextContent('sess-2')
    fireEvent.click(screen.getByText('Open Panel'))
    fireEvent.click(screen.getByText('Open File'))

    expect(openRightPanel).toHaveBeenCalledWith('panel-a')
    expect(openFileInEditor).toHaveBeenCalledWith('src/app.ts', 42)
    spy.mockRestore()
  })

  it('renders OverviewSlots sections with the session scope, hides crashing sections, and renders nothing without a scope', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const registry = new UiPluginRegistry()
    const scope: AgentSessionScope = {
      sessionId: 'sess-3',
      workspaceId: 'ws-3',
      workspacePath: '/workspace',
      isStreaming: false
    }

    function ThrowingSection(): ReactNode {
      throw new Error('details crash')
    }

    function WorkingSection({ scope: s }: { readonly scope: AgentSessionScope }): ReactNode {
      return <span data-testid="details-scope-workspace">{s.workspacePath}</span>
    }

    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.crash-details',
        setup(ctx) {
          ctx.slots.register(agentSessionDetailsSlot, {
            id: 'crash-details',
            component: ThrowingSection
          })
        }
      })
    )
    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.good-details',
        setup(ctx) {
          ctx.slots.register(agentSessionDetailsSlot, {
            id: 'good-details',
            component: WorkingSection
          })
        }
      })
    )

    const { unmount } = render(
      <CommandContextKeyProvider>
        <CherryPluginUiHostProvider>
          <AgentSessionPluginProvider scope={scope}>
            <div data-testid="host-details-sibling">Host section</div>
            <OverviewSlots registry={registry} />
          </AgentSessionPluginProvider>
        </CherryPluginUiHostProvider>
      </CommandContextKeyProvider>
    )

    expect(screen.getByTestId('details-scope-workspace')).toHaveTextContent('/workspace')
    expect(screen.getByTestId('host-details-sibling')).toBeInTheDocument()
    expect(screen.queryByText('details crash')).not.toBeInTheDocument()

    unmount()
    render(
      <CommandContextKeyProvider>
        <CherryPluginUiHostProvider>
          <OverviewSlots registry={registry} />
        </CherryPluginUiHostProvider>
      </CommandContextKeyProvider>
    )

    expect(screen.queryByTestId('details-scope-workspace')).not.toBeInTheDocument()
    spy.mockRestore()
  })

  it('renders AgentSessionSidebarBadgeSlots with error isolation and projects metadata from the registry', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const registry = new UiPluginRegistry()
    const scope: AgentSessionScope = {
      sessionId: 'sess-badge',
      workspaceId: 'ws-badge',
      workspacePath: '/workspace',
      environment: {
        id: 'env-1',
        name: 'feat/demo',
        path: '/worktrees/demo',
        pluginId: 'fixture.env',
        provisionerId: 'isolated'
      },
      isStreaming: false
    }

    function ThrowingBadge(): ReactNode {
      throw new Error('badge crash')
    }

    function WorkingBadge({ scope: s }: { readonly scope: AgentSessionScope }): ReactNode {
      return <span data-testid="sidebar-badge-env">{s.environment?.name}</span>
    }

    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.crash-badge',
        setup(ctx) {
          ctx.slots.register(agentSessionSidebarBadgeSlot, {
            id: 'crash-badge',
            order: 1,
            labelKey: 'badge.crash',
            component: ThrowingBadge
          })
        }
      })
    )
    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.good-badge',
        setup(ctx) {
          ctx.slots.register(agentSessionSidebarBadgeSlot, {
            id: 'good-badge',
            order: 2,
            labelKey: 'badge.good',
            defaultVisible: true,
            component: WorkingBadge
          })
        }
      })
    )

    function Harness() {
      const entries = useAgentSessionSidebarBadgeContributions(registry)
      return (
        <div data-testid="badge-count" data-count={entries.length}>
          <AgentSessionSidebarBadgeSlots entries={entries} scope={scope} />
        </div>
      )
    }

    render(
      <CommandContextKeyProvider>
        <CherryPluginUiHostProvider>
          <Harness />
        </CherryPluginUiHostProvider>
      </CommandContextKeyProvider>
    )

    expect(screen.getByTestId('badge-count')).toHaveAttribute('data-count', '2')
    expect(screen.getByTestId('sidebar-badge-env')).toHaveTextContent('feat/demo')
    expect(screen.queryByText('badge crash')).not.toBeInTheDocument()
    spy.mockRestore()
  })

  it('uses the registered page title in its own tab when a plugin translation arrives', async () => {
    const pluginId = 'fixture.pages'
    const pageId = 'plugin.fixture.pages.inbox'
    const registry = new UiPluginRegistry()
    const bridge = attachPluginI18nBridge(registry, i18n)
    const labels = Promise.withResolvers<Record<string, string>>()
    const updateTab = vi.fn<TabsContextValue['updateTab']>()
    const tab = { id: 'inbox-tab', type: 'route' as const, url: buildPluginPageUrl(pluginId, pageId), title: pageId }
    const tabs: Pick<TabsContextValue, 'tabs' | 'updateTab'> = { tabs: [tab], updateTab }
    registry.registerPlugin(
      defineUiPlugin({
        id: pluginId,
        setup(ctx) {
          ctx.i18n.registerLoaders({ 'en-us': () => labels.promise })
          ctx.slots.register(appLaunchpadPageSlot, {
            id: pageId,
            titleKey: 'inbox.title',
            icon: () => null,
            component: () => null
          })
        }
      })
    )
    try {
      render(
        <TabsContext value={tabs as TabsContextValue}>
          <TabIdContext value={tab.id}>
            <PluginAppPage pluginId={pluginId} pageId={pageId} registry={registry} />
          </TabIdContext>
        </TabsContext>
      )
      expect(updateTab).not.toHaveBeenCalled()
      await act(async () => labels.resolve({ 'inbox.title': 'Review PR' }))
      await waitFor(() =>
        expect(updateTab).toHaveBeenCalledWith(tab.id, expect.objectContaining({ title: 'Review PR' }))
      )
    } finally {
      registry.disablePlugin(pluginId)
      bridge.dispose()
    }
  })

  it('renders PluginAppPage inside PluginScopeProvider, isolates errors, and unmounts on disable', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const registry = new UiPluginRegistry()
    const DummyIcon = () => null

    function InboxPage() {
      return <div data-testid="plugin-sidebar-page-body">Account Inbox</div>
    }

    function CrashingPage(): ReactNode {
      throw new Error('sidebar page crash')
    }

    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.page-ok',
        setup(ctx) {
          ctx.slots.register(appLaunchpadPageSlot, {
            id: 'inbox',
            titleKey: 'page.title',
            icon: DummyIcon,
            component: InboxPage
          })
        }
      })
    )
    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.page-crash',
        setup(ctx) {
          ctx.slots.register(appLaunchpadPageSlot, {
            id: 'broken',
            titleKey: 'page.title',
            icon: DummyIcon,
            component: CrashingPage
          })
        }
      })
    )

    render(
      <CherryPluginUiHostProvider>
        <PluginAppPage pluginId="fixture.page-ok" pageId="inbox" registry={registry} />
      </CherryPluginUiHostProvider>
    )
    expect(screen.getByTestId('plugin-sidebar-page-body')).toHaveTextContent('Account Inbox')

    act(() => {
      registry.disablePlugin('fixture.page-ok')
    })
    expect(screen.queryByTestId('plugin-sidebar-page-body')).not.toBeInTheDocument()

    render(
      <CherryPluginUiHostProvider>
        <PluginAppPage pluginId="fixture.page-crash" pageId="broken" registry={registry} />
      </CherryPluginUiHostProvider>
    )
    expect(screen.queryByText('sidebar page crash')).not.toBeInTheDocument()
    spy.mockRestore()
  })

  it('forwards plugin.storage_cleared IPC events to matching uiPluginRegistry plugin onCacheCleared hooks until disabled', () => {
    const handlers = new Map<string, (payload: any) => void>()
    vi.spyOn(ipcApi, 'on').mockImplementation(((event: string, listener: (payload: any) => void) => {
      handlers.set(event, listener)
      return () => {
        if (handlers.get(event) === listener) handlers.delete(event)
      }
    }) as typeof ipcApi.on)
    vi.spyOn(ipcApi, 'request').mockResolvedValue([])

    const scopesA: Array<'cache' | 'data'> = []
    const scopesB: Array<'cache' | 'data'> = []
    const regA = uiPluginRegistry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.clear-a',
        setup(ctx) {
          ctx.onCacheCleared((scope) => scopesA.push(scope))
        }
      })
    )
    const regB = uiPluginRegistry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.clear-b',
        setup(ctx) {
          ctx.onCacheCleared((scope) => scopesB.push(scope))
        }
      })
    )

    try {
      const { unmount } = render(
        <CherryPluginUiHostProvider>
          <div>host</div>
        </CherryPluginUiHostProvider>
      )
      const storageCleared = handlers.get('plugin.storage_cleared')
      expect(storageCleared).toBeTypeOf('function')

      act(() => {
        storageCleared?.({ pluginId: 'fixture.clear-a', scope: 'cache' })
        storageCleared?.({ pluginId: 'fixture.clear-a', scope: 'data', generation: 2 })
      })
      expect(scopesA).toEqual(['cache', 'data'])
      expect(scopesB).toEqual([])

      act(() => {
        uiPluginRegistry.disablePlugin('fixture.clear-a')
        storageCleared?.({ pluginId: 'fixture.clear-a', scope: 'cache' })
      })
      expect(scopesA).toEqual(['cache', 'data'])
      unmount()
    } finally {
      regA.dispose()
      regB.dispose()
    }
  })

  it('renders PluginIcon across tile/glyph variants, right-panel svgIcon-only launchers, and reactive PluginPageTabIcon', () => {
    const VectorGlyph = () => <svg data-testid="vector-glyph" />
    const rawSvg = '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>'

    const tileSvg = render(<PluginIcon variant="tile" icon={VectorGlyph} svgIcon={rawSvg} />)
    expect(tileSvg.container.querySelector('img')).toHaveAttribute(
      'src',
      `data:image/svg+xml;charset=utf-8,${encodeURIComponent(rawSvg)}`
    )

    const glyphPreferred = render(<PluginIcon variant="glyph" icon={VectorGlyph} svgIcon={rawSvg} />)
    expect(glyphPreferred.getByTestId('vector-glyph')).toBeInTheDocument()

    const glyphSvgOnly = render(<PluginIcon variant="glyph" svgIcon="./assets/icon.svg" size={18} />)
    expect(glyphSvgOnly.container.querySelector('img')).toHaveAttribute('src', './assets/icon.svg')

    const unsafeFallback = render(<PluginIcon variant="tile" svgIcon="https://cdn.example/icon.svg" />)
    expect(unsafeFallback.container.querySelector('img')).toBeNull()
    expect(unsafeFallback.container.querySelector('svg')).toBeInTheDocument()

    const registry = new UiPluginRegistry()
    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.svg-rp',
        setup(ctx) {
          ctx.slots.register(agentRightPanelSlot, {
            id: 'rp-svg',
            titleKey: 'rp.title',
            svgIcon: rawSvg,
            resolve: (scope) => ({
              instanceKey: `rp:${scope.sessionId}`,
              readiness: 'ready'
            }),
            component: () => null
          })
          ctx.slots.register(appLaunchpadPageSlot, {
            id: 'board',
            titleKey: 'board.title',
            svgIcon: rawSvg,
            component: () => null
          })
        }
      })
    )

    let launcherIconRender: ReturnType<typeof usePluginRightPanelCapabilities>[number]['launcher']
    function ProbeLauncher() {
      const caps = usePluginRightPanelCapabilities<AgentSessionScope>((s) => s, registry)
      launcherIconRender = caps[0]?.launcher
      return null
    }
    render(<ProbeLauncher />)
    expect(launcherIconRender).toBeDefined()
    const LauncherIcon = launcherIconRender!.icon
    const launcherView = render(<LauncherIcon className="size-4" />)
    expect(launcherView.container.querySelector('img')).toHaveAttribute(
      'src',
      `data:image/svg+xml;charset=utf-8,${encodeURIComponent(rawSvg)}`
    )

    const tabIconView = render(
      <PluginPageTabIcon pluginId="fixture.svg-rp" pageId="board" size={16} registry={registry} />
    )
    expect(tabIconView.container.querySelector('img')).toHaveAttribute(
      'src',
      `data:image/svg+xml;charset=utf-8,${encodeURIComponent(rawSvg)}`
    )

    act(() => {
      registry.disablePlugin('fixture.svg-rp')
    })
    expect(tabIconView.container.querySelector('img')).toBeNull()
    expect(tabIconView.container.querySelector('svg')).toBeInTheDocument()
  })

  it('resolves UiPluginRegistry.getPluginIcon with static settings fallback and clears on disposal', () => {
    const registry = new UiPluginRegistry()
    const ComponentIcon = () => null
    const SettingsIcon = () => null

    const regTopLevel = registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.icon-top',
        icon: ComponentIcon,
        svgIcon: '<svg viewBox="0 0 16 16"></svg>',
        settings: {
          titleKey: 'settings.title',
          icon: SettingsIcon,
          svgIcon: './fallback.svg'
        },
        setup() {}
      })
    )

    const regDisabledSettings = registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.icon-settings',
        settings: {
          titleKey: 'settings.beta',
          icon: SettingsIcon,
          svgIcon: './beta.svg'
        },
        setup() {}
      }),
      { enabled: false }
    )

    expect(registry.getPluginIcon('fixture.icon-top')).toEqual({
      icon: ComponentIcon,
      svgIcon: '<svg viewBox="0 0 16 16"></svg>'
    })
    expect(registry.getPluginIcon('fixture.icon-settings')).toEqual({
      icon: SettingsIcon,
      svgIcon: './beta.svg'
    })
    expect(registry.getPluginIcon('fixture.missing')).toBeUndefined()

    regTopLevel.dispose()
    regDisabledSettings.dispose()
    expect(registry.getPluginIcon('fixture.icon-top')).toBeUndefined()
    expect(registry.getPluginIcon('fixture.icon-settings')).toBeUndefined()
  })

  it('keeps delayed RPC callbacks bound to the publication that rendered their controls', async () => {
    const registry = new UiPluginRegistry()
    const { id } = versionControlPlugin
    let generation: number = versionControlPlugin.generation
    const calls: number[] = []
    vi.spyOn(ipcApi, 'request').mockImplementation(async (route, input) => {
      if (route === 'plugin.list') return []
      if (route === 'plugin.ui_manifest') return { ...versionControlPublication, generation }
      if (route === 'plugin.rpc.call') {
        if (input && typeof input === 'object' && 'generation' in input && typeof input.generation === 'number')
          calls.push(input.generation)
        return { ok: true, data: true }
      }
      return undefined
    })
    let run = async () => {}
    function Probe() {
      const client = usePluginRpcClient() as unknown as { publish(input: object): Promise<void> }
      run = async () => {
        await client.publish({})
      }
      return null
    }
    const view = render(
      <CherryPluginUiHostProvider registry={registry}>
        <PluginScopeProvider pluginId={id}>
          <Probe />
        </PluginScopeProvider>
      </CherryPluginUiHostProvider>
    )
    await act(async () => registry.sync(versionControlPlugin, true, () => import('../surfaceModule')))
    const delayed = run
    generation++
    await act(async () =>
      registry.sync({ ...versionControlPlugin, generation }, false, () => import('../surfaceModule'))
    )
    await run()
    await delayed()
    expect(calls).toEqual([generation, generation - 1])
    view.unmount()
  })

  it('refreshes both native slots only on the published workspace event', async () => {
    const registry = new UiPluginRegistry()
    const { id } = versionControlPlugin
    const event = 'other.workspace.changed'
    const scope: AgentSessionScope = { sessionId: 's', workspaceId: 'w', workspacePath: '/repo', isStreaming: false }
    const listeners = new Set<
      (input: { pluginId: string; event: string; payload: { workspacePath: string } }) => void
    >()
    vi.spyOn(ipcApi, 'on').mockImplementation((channel, handler) => {
      if (channel !== 'plugin.event') return () => {}
      const listen = handler as (input: { pluginId: string; event: string; payload: { workspacePath: string } }) => void
      listeners.add(listen)
      return () => listeners.delete(listen)
    })
    const current = vi.fn(() => ({
      target: 'ref',
      label: 'ref',
      dirtyCount: 1,
      actions: [{ kind: 'message', id: 'save', titleKey: 'Save changes', labelKey: 'Record revision' }]
    }))
    const files = vi.fn(() => ({
      scopeId: 'opaque',
      files: [{ path: 'a.txt', kind: 'added', previousPath: null, binary: false, additions: 1, deletions: 0 }]
    }))
    vi.spyOn(ipcApi, 'request').mockImplementation(async (route, input) => {
      if (route === 'plugin.list') return []
      if (route === 'plugin.ui_manifest')
        return {
          ...versionControlPublication,
          declaration: {
            versionControl: {
              version: 1,
              changeEvent: event,
              header: { id: 'quick', labelKey: 'Quick actions' },
              summary: { id: 'files', labelKey: 'Files' }
            }
          }
        }
      if (
        route === 'plugin.rpc.call' &&
        input &&
        typeof input === 'object' &&
        'path' in input &&
        Array.isArray(input.path)
      ) {
        if (input.path.join('.') === 'changes.status') return { ok: true, data: current() }
        if (input.path.join('.') === 'changes.working') return { ok: true, data: files() }
      }
      return undefined
    })
    const view = render(
      <CherryPluginUiHostProvider registry={registry}>
        <div />
      </CherryPluginUiHostProvider>
    )
    try {
      await act(async () => registry.sync(versionControlPlugin, true, () => import('../surfaceModule')))
      const Header = registry.getExtensions(agentSessionHeaderSlot)[0].contribution.component
      const Section = registry.getExtensions(agentSessionDetailsSlot)[0].contribution.component
      view.rerender(
        <CherryPluginUiHostProvider registry={registry}>
          <AgentSessionPluginProvider scope={scope}>
            <PluginScopeProvider pluginId={id}>
              <Header scope={scope} />
            </PluginScopeProvider>
            <PluginScopeProvider pluginId={id}>
              <Section scope={scope} />
            </PluginScopeProvider>
          </AgentSessionPluginProvider>
        </CherryPluginUiHostProvider>
      )
      await screen.findByTitle('a.txt')
      await waitFor(() => expect(screen.getAllByRole('button', { name: 'Record revision' })).toHaveLength(2))
      current.mockClear()
      files.mockClear()
      const emit = async (workspacePath: string, name = event) =>
        act(async () => {
          for (const listener of listeners) listener({ pluginId: id, event: name, payload: { workspacePath } })
        })
      await emit('/elsewhere')
      await emit('/repo', 'unrelated')
      expect(current).not.toHaveBeenCalled()
      expect(files).not.toHaveBeenCalled()
      files.mockReturnValue({ scopeId: 'opaque', files: [] })
      current.mockReturnValue({ target: 'ref', label: 'ref', dirtyCount: 0, actions: [] })
      await emit('/repo')
      await waitFor(() => expect(screen.queryByTitle('a.txt')).toBeNull())
      await waitFor(() => expect(screen.queryAllByRole('button', { name: 'Record revision' })).toHaveLength(0))
      expect(files).toHaveBeenCalledOnce()
    } finally {
      view.unmount()
    }
  })

  it('opens provider-supplied help and revokes window actions when the published controls retire', async () => {
    const registry = new UiPluginRegistry()
    const { id } = versionControlPlugin
    const open = vi.spyOn(websiteService, 'openExternalWebsite').mockResolvedValue(undefined)
    const warn = vi.spyOn(toast, 'warning').mockImplementation(() => '')
    vi.spyOn(ipcApi, 'request').mockImplementation(async (route) => {
      if (route === 'plugin.list') return []
      if (route === 'plugin.ui_manifest') return versionControlPublication
      if (route === 'plugin.rpc.call')
        return {
          ok: true,
          data: {
            tone: 'error',
            labelKey: 'settings.status.missing',
            fields: [],
            helpUrl: 'https://example.org/provider/help'
          } satisfies VcsEnvironment
        }
      return undefined
    })
    const view = render(
      <CherryPluginUiHostProvider registry={registry}>
        <div />
      </CherryPluginUiHostProvider>
    )
    const activation = Object.getOwnPropertyDescriptor(navigator, 'userActivation')
    try {
      await act(async () => registry.sync(versionControlPlugin, true, () => import('../surfaceModule')))
      const Card = registry.getSettingsPage(id)!.contribution.component!
      view.rerender(
        <CherryPluginUiHostProvider registry={registry}>
          <PluginScopeProvider pluginId={id}>
            <Card pluginId={id} />
          </PluginScopeProvider>
        </CherryPluginUiHostProvider>
      )
      Object.defineProperty(navigator, 'userActivation', { configurable: true, value: { isActive: true } })
      const help = i18n.t('settings.status.install_docs', { ns: getPluginI18nNamespace(id) })
      fireEvent.click(await screen.findByRole('button', { name: help }))
      await waitFor(() => expect(open).toHaveBeenCalledWith('https://example.org/provider/help'))
      const actions = registry.getApi(id)!.window
      actions.notify({ level: 'warn', title: 'Branch in use' })
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ title: 'Branch in use' }))
      await act(async () =>
        registry.sync({ ...versionControlPlugin, installState: 'installed-disabled', runtimeState: 'dormant' })
      )
      expect(() => actions.notify({ level: 'warn', title: 'Late result' })).toThrow()
      expect(warn).toHaveBeenCalledOnce()
    } finally {
      if (activation) Object.defineProperty(navigator, 'userActivation', activation)
      else Reflect.deleteProperty(navigator, 'userActivation')
      view.unmount()
    }
  })

  it('activates only the published version controls, then retires them with the owner', async () => {
    const registry = new UiPluginRegistry()
    const { id } = versionControlPlugin
    vi.spyOn(ipcApi, 'request').mockImplementation(async (route) => {
      if (route === 'plugin.list') return [versionControlPlugin]
      if (route === 'plugin.ui_manifest') return versionControlPublication
      return undefined
    })
    const view = render(
      <CherryPluginUiHostProvider registry={registry}>
        <div>host</div>
      </CherryPluginUiHostProvider>
    )
    try {
      await waitFor(() => expect(registry.isEnabled(id)).toBe(true))
      expect(registry.isRegistered('builtin.vcs')).toBe(false)
      expect(registry.isRegistered('cherry.git')).toBe(false)
      expect(registry.getSettingsPage(id)?.contribution).toMatchObject({
        titleKey: 'plugin.title',
        componentTitleKey: 'settings.status.title',
        component: expect.any(Function)
      })
      expect(registry.getPluginIcon(id)?.svgIcon).toBe(versionControlPublication.artwork['icon.svg'])
      expect(registry.getExtensions(agentRightPanelSlot)).toEqual([])
      expect(registry.getExtensions(agentDiffSourcePoint)).toMatchObject([
        { pluginId: id, contribution: { id: 'plugin.test.version-control.vcs.changes' } }
      ])
      expect(registry.getExtensions(agentWorkspaceSourceSlot)).toMatchObject([
        { pluginId: id, contribution: { id: 'plugin.test.version-control.git-clone', order: 10 } }
      ])
      await act(async () =>
        registry.sync({ ...versionControlPlugin, installState: 'installed-disabled', runtimeState: 'dormant' })
      )
      expect(registry.isRegistered(id)).toBe(false)
      expect(registry.getSettingsPage(id)).toBeUndefined()
      expect(registry.getExtensions(agentDiffSourcePoint)).toEqual([])
      expect(registry.getExtensions(agentWorkspaceSourceSlot)).toEqual([])
    } finally {
      view.unmount()
    }
  })

  it('re-bootstraps and re-syncs without duplicate-registration errors when HMR swaps getBuiltins or registry', async () => {
    const pluginId = 'fixture.hmr'
    const makeList = (generation: number): PluginDescriptorSummary[] => [
      {
        id: pluginId,
        version: '1.0.0',
        builtin: true,
        installState: 'installed-enabled',
        runtimeState: 'active',
        generation
      }
    ]
    let generation = 1
    vi.spyOn(ipcApi, 'request').mockImplementation(async (route) => {
      if (route === 'plugin.list') return makeList(generation)
      return undefined
    })

    const setupV1 = vi.fn()
    const setupV2 = vi.fn()
    const getBuiltinsV1 = () => [
      defineUiPlugin({
        id: pluginId,
        settings: { titleKey: 'v1.title' },
        setup: setupV1
      })
    ]
    const getBuiltinsV2 = () => [
      defineUiPlugin({
        id: pluginId,
        settings: { titleKey: 'v2.title' },
        setup: setupV2
      })
    ]

    const registryA = new UiPluginRegistry()
    const registryB = new UiPluginRegistry()
    const view = render(
      <CherryPluginUiHostProvider registry={registryA} getBuiltins={getBuiltinsV1}>
        <div>host</div>
      </CherryPluginUiHostProvider>
    )

    try {
      await waitFor(() => {
        expect(registryA.isEnabled(pluginId)).toBe(true)
      })
      expect(registryA.getSettingsPage(pluginId)?.contribution.titleKey).toBe('v1.title')
      expect(setupV1).toHaveBeenCalledTimes(1)

      generation = 2
      view.rerender(
        <CherryPluginUiHostProvider registry={registryA} getBuiltins={getBuiltinsV2}>
          <div>host</div>
        </CherryPluginUiHostProvider>
      )

      await waitFor(() => {
        expect(registryA.getSettingsPage(pluginId)?.contribution.titleKey).toBe('v2.title')
      })
      expect(registryA.isEnabled(pluginId)).toBe(true)
      expect(setupV2).toHaveBeenCalledTimes(1)

      generation = 3
      view.rerender(
        <CherryPluginUiHostProvider registry={registryB} getBuiltins={getBuiltinsV2}>
          <div>host</div>
        </CherryPluginUiHostProvider>
      )

      await waitFor(() => {
        expect(registryB.isEnabled(pluginId)).toBe(true)
      })
      expect(registryA.isRegistered(pluginId)).toBe(false)
      expect(registryB.getSettingsPage(pluginId)?.contribution.titleKey).toBe('v2.title')
      expect(setupV2).toHaveBeenCalledTimes(2)
    } finally {
      view.unmount()
    }
  })

  it('withholds builtin UI contributions while backend runtimeState is faulted until state_changed recovers', async () => {
    const handlers = new Map<string, (payload: any) => void>()
    vi.spyOn(ipcApi, 'on').mockImplementation(((event: string, listener: (payload: any) => void) => {
      handlers.set(event, listener)
      return () => {
        if (handlers.get(event) === listener) handlers.delete(event)
      }
    }) as typeof ipcApi.on)

    const pluginId = 'fixture.faulted-source'
    const StubSource = () => <div>stub</div>
    const getFaultedBuiltins = () => [
      defineUiPlugin({
        id: pluginId,
        setup(ctx) {
          ctx.contribute(agentWorkspaceSourceSlot, {
            id: 'stub-source',
            labelKey: 'stub.label',
            component: StubSource
          })
        }
      })
    ]

    vi.spyOn(ipcApi, 'request').mockImplementation(async (route) => {
      if (route === 'plugin.list') {
        return [
          {
            id: pluginId,
            version: '0.0.1',
            builtin: true,
            installState: 'installed-enabled' as const,
            runtimeState: 'faulted' as const,
            lastError: 'Setup fault',
            revision: 1,
            generation: 1
          }
        ] satisfies PluginDescriptorSummary[]
      }
      return undefined
    })

    const registry = new UiPluginRegistry()
    const view = render(
      <CherryPluginUiHostProvider registry={registry} getBuiltins={getFaultedBuiltins}>
        <div>host</div>
      </CherryPluginUiHostProvider>
    )

    try {
      await waitFor(() => expect(ipcApi.request).toHaveBeenCalledWith('plugin.list'))
      await Promise.resolve()

      expect(registry.isRegistered(pluginId)).toBe(true)
      expect(registry.isEnabled(pluginId)).toBe(false)
      expect(registry.getExtensions(agentWorkspaceSourceSlot)).toEqual([])

      act(() => {
        handlers.get('plugin.state_changed')?.({
          id: pluginId,
          version: '0.0.1',
          builtin: true,
          installState: 'installed-enabled',
          runtimeState: 'active',
          revision: 2,
          generation: 2
        } satisfies PluginDescriptorSummary)
      })

      await waitFor(() => expect(registry.isEnabled(pluginId)).toBe(true))
      expect(registry.getExtensions(agentWorkspaceSourceSlot)).toEqual([
        expect.objectContaining({
          pluginId,
          contribution: expect.objectContaining({ id: 'stub-source' })
        })
      ])
    } finally {
      view.unmount()
    }
  })
})
