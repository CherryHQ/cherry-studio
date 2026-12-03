import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createInstance } from 'i18next'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { PluginErrorCode } from '@cherrystudio/plugin-sdk'
import {
  defineUiPlugin,
  getPluginContextKey,
  getPluginI18nNamespace,
  PluginScopeProvider,
  type SessionScope,
  UiPluginRegistry,
  usePluginContextKey,
  usePluginRpcClient
} from '@cherrystudio/plugin-sdk/ui'
import { RightPanelProvider, RightPanelViewport } from '@renderer/components/chat/panes/Shell'
import { CommandContextKeyProvider } from '@renderer/components/command/CommandContextKeyProvider'
import { useCommandContextSnapshot } from '@renderer/hooks/command'
import { ipcApi } from '@renderer/ipc'
import { attachPluginI18nBridge } from '@renderer/services/plugins/uiPluginRegistry'

import { CherryPluginUiHostProvider, PluginSessionScopeProvider } from '../CherryPluginUiHostProvider'
import { usePluginRightPanelCapabilities } from '../usePluginRightPanelCapabilities'

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    TooltipSurface: ({ children }: { children?: ReactNode }) => <>{children}</>
  }
})

vi.mock('@renderer/services/plugins/uiPluginRegistry', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    bootstrapBuiltinUiPlugins: vi.fn()
  }
})

describe('Renderer plugin host bridges', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('bridges plugin right-panel slots into RightPanelProvider and isolates render crashes in ErrorBoundary', () => {
    const registry = new UiPluginRegistry()
    const scope: SessionScope = {
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      workspacePath: '/repo',
      isStreaming: false
    }

    function ThrowingPanel(): ReactNode {
      throw new Error('plugin render crash')
    }

    registry.registerPlugin(
      defineUiPlugin({
        id: 'test.crashy',
        setup(ctx) {
          ctx.slots.register('agent.rightPanel', {
            id: 'plugin.crashy.panel',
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
      const capabilities = usePluginRightPanelCapabilities<SessionScope>((s) => s, registry)
      return (
        <CherryPluginUiHostProvider>
          <PluginSessionScopeProvider scope={scope}>
            <RightPanelProvider
              capabilities={capabilities}
              scope={scope}
              defaultPanelId="plugin.crashy.panel"
              defaultOpen>
              <div data-testid="host-sibling">Host stays alive</div>
              <RightPanelViewport />
            </RightPanelProvider>
          </PluginSessionScopeProvider>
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
    const expectedKey = getPluginContextKey('builtin.git', 'hasChanges')
    expect(expectedKey).toBe('plugin.builtin.git.hasChanges')

    function ContextWriter({ active }: { active: boolean }) {
      usePluginContextKey('hasChanges', active)
      return null
    }

    function ContextReader() {
      const snapshot = useCommandContextSnapshot()
      return <div data-testid="ctx-val">{String(snapshot.get(expectedKey))}</div>
    }

    const { rerender } = render(
      <CommandContextKeyProvider>
        <CherryPluginUiHostProvider>
          <PluginScopeProvider pluginId="builtin.git">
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

  it('invokes plugin.rpc.call via oRPC Proxy client and propagates domain PluginError codes', async () => {
    const requestSpy = vi.spyOn(ipcApi, 'request').mockImplementation(async (route: any, input: any) => {
      if (route === 'plugin.rpc.call' && input.path.join('.') === 'status.get') {
        return { ok: true, data: { branch: 'feat/test' } } as any
      }
      if (route === 'plugin.rpc.call' && input.path.join('.') === 'status.fail') {
        return {
          ok: false,
          error: { code: 'GIT_NOT_A_REPO', message: 'Not a git repo', outcome: 'response-received' }
        } as any
      }
      if (route === 'plugin.rpc.cancel') {
        return { cancelled: true } as any
      }
      return { ok: false, error: { code: PluginErrorCode.NOT_FOUND, message: 'unknown' } } as any
    })

    let capturedResult = ''
    let capturedErrorCode = ''

    function RpcConsumer() {
      const client = usePluginRpcClient('builtin.git') as unknown as {
        status: {
          get(input: { repoRoot: string }): Promise<{ branch: string }>
          fail(input: { repoRoot: string }): Promise<void>
        }
      }
      return (
        <button
          type="button"
          onClick={async () => {
            const ok = await client.status.get({ repoRoot: '/repo' })
            capturedResult = ok.branch
            try {
              await client.status.fail({ repoRoot: '/tmp' })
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
        <CherryPluginUiHostProvider>
          <RpcConsumer />
        </CherryPluginUiHostProvider>
      </CommandContextKeyProvider>
    )

    await act(async () => {
      fireEvent.click(screen.getByText('Run RPC'))
    })

    await waitFor(() => {
      expect(capturedResult).toBe('feat/test')
      expect(capturedErrorCode).toBe('GIT_NOT_A_REPO')
    })
    expect(requestSpy).toHaveBeenCalledWith(
      'plugin.rpc.call',
      expect.objectContaining({ pluginId: 'builtin.git', path: ['status', 'get'], input: { repoRoot: '/repo' } })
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
      default: { 'changes.title': '变更列表', 'common.save': '插件保存' }
    }))
    const jaLoader = vi.fn(async () => ({ 'changes.title': '変更' }))

    const registry = new UiPluginRegistry()
    const bridgeDisposable = attachPluginI18nBridge(registry, testI18n)

    registry.registerPlugin(
      defineUiPlugin({
        id: 'builtin.git',
        setup(ctx) {
          ctx.i18n.registerLoaders({
            'en-us': async () => ({ 'changes.title': 'Changes', 'common.save': 'Plugin Save' }),
            'zh-cn': zhLoader,
            'ja-jp': jaLoader
          })
        }
      })
    )

    const ns = [getPluginI18nNamespace('builtin.git'), 'translation']
    await waitFor(() => {
      expect(testI18n.t('changes.title', { ns })).toBe('Changes')
    })
    // Host namespace stays untouched even when plugin defines the same key.
    expect(testI18n.t('common.save', { ns: 'translation' })).toBe('Host Save')
    expect(testI18n.t('common.save', { ns })).toBe('Plugin Save')
    expect(testI18n.t('shared.only', { ns })).toBe('From Host')
    // Unselected locales are not eagerly loaded.
    expect(zhLoader).not.toHaveBeenCalled()
    expect(jaLoader).not.toHaveBeenCalled()

    // Switching language triggers lazy loader for zh-CN only.
    await testI18n.changeLanguage('zh-CN')
    await waitFor(() => {
      expect(testI18n.t('changes.title', { ns })).toBe('变更列表')
    })
    expect(zhLoader).toHaveBeenCalledTimes(1)
    expect(jaLoader).not.toHaveBeenCalled()
    expect(testI18n.t('common.save', { ns: 'translation' })).toBe('宿主保存')

    // Disabling the plugin removes its namespace bundles cleanly.
    registry.disablePlugin('builtin.git')
    expect(testI18n.hasResourceBundle('en-US', getPluginI18nNamespace('builtin.git'))).toBe(false)
    expect(testI18n.hasResourceBundle('zh-CN', getPluginI18nNamespace('builtin.git'))).toBe(false)
    bridgeDisposable.dispose()
  })
})
