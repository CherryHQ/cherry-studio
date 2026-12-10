import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { PluginDescriptorSummary } from '@cherrystudio/plugin-sdk'
import { defineUiPlugin, UiPluginRegistry } from '@cherrystudio/plugin-sdk/ui'
import type * as CherryUi from '@cherrystudio/ui'
import { cacheService } from '@data/CacheService'
import { CherryPluginUiHostProvider } from '@renderer/components/plugins/CherryPluginUiHostProvider'
import { ipcApi } from '@renderer/ipc'
import {
  attachPluginI18nBridge,
  clearPluginUiPersistCache,
  uiPluginRegistry
} from '@renderer/services/plugins/uiPluginRegistry'

import { PluginSettingsDetail } from '../PluginSettingsDetail'
import { PluginsSettings } from '../PluginsSettings'

const { navigateMock, listeners } = vi.hoisted(() => ({
  navigateMock: vi.fn(),
  listeners: new Map<string, Set<(payload: unknown) => void>>()
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const mocked = await importOriginal<typeof CherryUi>()
  const actual = await vi.importActual<typeof CherryUi>('@cherrystudio/ui')
  return {
    ...mocked,
    Tabs: actual.Tabs,
    TabsList: actual.TabsList,
    TabsTrigger: actual.TabsTrigger,
    TabsContent: actual.TabsContent
  }
})

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigateMock
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: vi.fn(),
    on: vi.fn((event: string, listener: (payload: unknown) => void) => {
      const bucket = listeners.get(event) ?? new Set()
      bucket.add(listener)
      listeners.set(event, bucket)
      return () => {
        bucket.delete(listener)
      }
    })
  },
  useIpcOn: (event: string, listener: (payload: unknown) => void) => {
    const bucket = listeners.get(event) ?? new Set()
    bucket.add(listener)
    listeners.set(event, bucket)
  }
}))

vi.mock('@renderer/services/plugins/uiPluginRegistry', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    bootstrapBuiltinUiPlugins: vi.fn()
  }
})

function emitIpcEvent(event: string, payload: unknown): void {
  for (const listener of listeners.get(event) ?? []) {
    listener(payload)
  }
}

describe('PluginsSettings lifecycle sync and Clear Data', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    listeners.clear()
    cacheService.setPersist('plugin.ui_persist_cache', {})
    await i18n.changeLanguage('en-US')
  })

  it('purges only target plugin bucket from nested plugin.ui_persist_cache without colliding with adjacent IDs', () => {
    cacheService.setPersist('plugin.ui_persist_cache', {
      'fixture.a': { tab: 'files', draft: 'hello' },
      'fixture.a.extra': { tab: 'extra' },
      'fixture.ab': { tab: 'ab' },
      'fixture.b': { tab: 'issues' }
    })

    clearPluginUiPersistCache('fixture.a')

    expect(cacheService.getPersist('plugin.ui_persist_cache')).toEqual({
      'fixture.a.extra': { tab: 'extra' },
      'fixture.ab': { tab: 'ab' },
      'fixture.b': { tab: 'issues' }
    })
  })

  it('syncs uiPluginRegistry and clears renderer persist cache on Main broadcast events', async () => {
    const pluginId = 'fixture.sync.broadcast'
    const unregister = uiPluginRegistry.registerPlugin(
      defineUiPlugin({
        id: pluginId,
        setup() {}
      }),
      { enabled: true }
    )

    vi.mocked(ipcApi.request).mockResolvedValue([])
    cacheService.setPersist('plugin.ui_persist_cache', {
      [pluginId]: { view: 'split' },
      'fixture.other': { view: 'list' }
    })

    try {
      const { unmount } = render(
        <CherryPluginUiHostProvider>
          <div>host</div>
        </CherryPluginUiHostProvider>
      )

      expect(uiPluginRegistry.isEnabled(pluginId)).toBe(true)

      act(() => {
        emitIpcEvent('plugin.state_changed', {
          id: pluginId,
          version: '1.0.0',
          builtin: true,
          installState: 'installed-disabled',
          runtimeState: 'disposed',
          generation: 2
        } satisfies PluginDescriptorSummary)
      })
      expect(uiPluginRegistry.isEnabled(pluginId)).toBe(false)

      act(() => {
        emitIpcEvent('plugin.state_changed', {
          id: pluginId,
          version: '1.0.0',
          builtin: true,
          installState: 'installed-enabled',
          runtimeState: 'active',
          generation: 3
        } satisfies PluginDescriptorSummary)
      })
      expect(uiPluginRegistry.isEnabled(pluginId)).toBe(true)

      act(() => {
        emitIpcEvent('plugin.storage_cleared', { pluginId, scope: 'data' })
      })
      expect(cacheService.getPersist('plugin.ui_persist_cache')).toEqual({
        'fixture.other': { view: 'list' }
      })

      unmount()
    } finally {
      unregister.dispose()
    }
  })

  it('renders canonical serverPlugins from plugin.list, exposes Configure for metadata-only plugins, persists toggles via Main, and syncs remote state', async () => {
    const registry = new UiPluginRegistry()
    const bridge = attachPluginI18nBridge(registry, i18n)
    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.remote',
        i18n: {
          resources: {
            'en-us': {
              'plugin.title': 'Fixture Remote',
              'plugin.desc': 'Metadata-only description'
            }
          }
        },
        settings: { titleKey: 'plugin.title', descriptionKey: 'plugin.desc' },
        setup() {}
      }),
      { enabled: true }
    )
    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.orphan.ui',
        i18n: {
          resources: {
            'en-us': { 'plugin.title': 'Orphan Ui Only' }
          }
        },
        settings: { titleKey: 'plugin.title' },
        setup() {}
      }),
      { enabled: true }
    )

    vi.mocked(ipcApi.request).mockImplementation(async (route: any, input?: any) => {
      if (route === 'plugin.list' || route === 'plugin.catalog') {
        return [
          {
            id: 'fixture.remote',
            version: '1.0.0',
            builtin: true,
            installState: 'installed-enabled',
            runtimeState: 'active',
            generation: 1,
            source: 'builtin',
            display: { displayName: 'Fixture Remote' },
            skills: [],
            mcpServers: []
          },
          {
            id: 'fixture.server-only',
            version: '1.0.0',
            builtin: false,
            installState: 'installed-enabled',
            runtimeState: 'active',
            generation: 1,
            source: 'remote',
            display: { displayName: 'fixture.server-only' },
            skills: [],
            mcpServers: []
          }
        ]
      }
      if (route === 'plugin.set_enabled') {
        return {
          id: (input as { pluginId: string }).pluginId,
          version: '1.0.0',
          builtin: true,
          installState: (input as { enabled: boolean }).enabled ? 'installed-enabled' : 'installed-disabled',
          runtimeState: (input as { enabled: boolean }).enabled ? 'active' : 'disposed',
          generation: 2
        }
      }
      return undefined
    })

    try {
      render(<PluginsSettings registry={registry} />)

      expect(await screen.findByText('Fixture Remote')).toBeInTheDocument()
      expect(screen.getByText('Metadata-only description')).toBeInTheDocument()
      expect(screen.getByText('fixture.server-only')).toBeInTheDocument()
      expect(screen.queryByText('Orphan Ui Only')).not.toBeInTheDocument()

      const configureButtons = screen.getAllByRole('button', { name: /(Configure|Details)/i })
      expect(configureButtons).toHaveLength(2)
      fireEvent.click(configureButtons[0])
      expect(navigateMock).toHaveBeenCalledWith({
        to: '/settings/plugins/$pluginId',
        params: { pluginId: 'fixture.remote' }
      })

      const switches = screen.getAllByRole('switch')
      expect(switches[0]).toBeChecked()

      await act(async () => {
        fireEvent.click(switches[0])
      })

      expect(ipcApi.request).toHaveBeenCalledWith('plugin.set_enabled', {
        pluginId: 'fixture.remote',
        enabled: false
      })
      expect(registry.isEnabled('fixture.remote')).toBe(false)

      act(() => {
        emitIpcEvent('plugin.state_changed', {
          id: 'fixture.remote',
          version: '1.0.0',
          builtin: true,
          installState: 'installed-enabled',
          runtimeState: 'active',
          generation: 3
        } satisfies PluginDescriptorSummary)
      })

      await waitFor(() => {
        expect(switches[0]).toBeChecked()
      })
    } finally {
      bridge.dispose()
    }
  })

  it('renders PluginSettingsDetail for metadata-only plugins, clears Main + local cache, and shows notFound only for unknown IDs', async () => {
    const registry = new UiPluginRegistry()
    const bridge = attachPluginI18nBridge(registry, i18n)
    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.meta',
        i18n: {
          resources: {
            'en-us': {
              'plugin.title': 'Metadata Plugin',
              'plugin.desc': 'Clear cache only plugin'
            }
          }
        },
        settings: { titleKey: 'plugin.title', descriptionKey: 'plugin.desc' },
        setup() {}
      }),
      { enabled: true }
    )
    cacheService.setPersist('plugin.ui_persist_cache', {
      'fixture.meta': { draft: 'cached' },
      'fixture.other': { draft: 'keep' }
    })

    vi.mocked(ipcApi.request).mockImplementation(async (route: any) => {
      if (route === 'plugin.list' || route === 'plugin.catalog') {
        return [
          {
            id: 'fixture.meta',
            version: '1.0.0',
            builtin: true,
            installState: 'installed-enabled',
            runtimeState: 'active',
            generation: 1,
            source: 'builtin',
            display: { displayName: 'Metadata Plugin' },
            skills: [],
            mcpServers: []
          }
        ]
      }
      return undefined
    })

    try {
      const { unmount } = render(<PluginSettingsDetail pluginId="fixture.meta" registry={registry} />)

      expect(await screen.findByText('Clear cache only plugin')).toBeInTheDocument()
      expect(screen.queryByText('Plugin not found.')).not.toBeInTheDocument()

      const clearButton = screen.getByRole('button', { name: /Clear Cache/i })
      expect(clearButton).not.toBeDisabled()
      await act(async () => {
        fireEvent.click(clearButton)
      })

      expect(ipcApi.request).toHaveBeenCalledWith('plugin.clear_cache', { pluginId: 'fixture.meta' })
      expect(cacheService.getPersist('plugin.ui_persist_cache')).toEqual({
        'fixture.other': { draft: 'keep' }
      })

      unmount()

      render(<PluginSettingsDetail pluginId="fixture.missing" registry={registry} />)
      expect(await screen.findByText('Plugin not found.')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /Clear Cache/i })).toBeDisabled()
    } finally {
      bridge.dispose()
    }
  })

  it('confirms Clear Data, invokes plugin.clear_data, purges UI persist cache, and reloads settings', async () => {
    const registry = new UiPluginRegistry()
    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.detail',
        settings: {
          titleKey: 'Fixture Detail',
          schema: [{ key: 'customPath', type: 'string', labelKey: 'Custom Path', defaultValue: '' }]
        },
        setup() {}
      }),
      { enabled: true }
    )

    let settingsReads = 0
    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.list' || route === 'plugin.catalog') {
        return [
          {
            id: 'fixture.detail',
            version: '1.0.0',
            builtin: true,
            installState: 'installed-enabled',
            runtimeState: 'active',
            generation: 1,
            source: 'builtin',
            display: { displayName: 'Fixture Detail' },
            skills: [],
            mcpServers: []
          }
        ]
      }
      if (route === 'plugin.settings.get') {
        settingsReads += 1
        return settingsReads === 1 ? { customPath: '/old/path' } : {}
      }
      if (route === 'plugin.clear_data') return undefined
      return undefined
    }) as typeof ipcApi.request)

    cacheService.setPersist('plugin.ui_persist_cache', {
      'fixture.detail': { filter: 'open' },
      'fixture.other': { filter: 'closed' }
    })

    render(<PluginSettingsDetail pluginId="fixture.detail" registry={registry} />)

    const input = await screen.findByDisplayValue('/old/path')
    expect(input).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /(clear data|清除数据)/i }))
    expect(ipcApi.request).not.toHaveBeenCalledWith('plugin.clear_data', expect.anything())

    const confirmButtons = screen.getAllByRole('button', { name: /(clear data|清除数据)/i })
    fireEvent.click(confirmButtons[confirmButtons.length - 1])

    await waitFor(() => {
      expect(ipcApi.request).toHaveBeenCalledWith('plugin.clear_data', { pluginId: 'fixture.detail' })
    })
    await waitFor(() => {
      expect(screen.getByRole('textbox')).toHaveValue('')
    })
    expect(cacheService.getPersist('plugin.ui_persist_cache')).toEqual({
      'fixture.other': { filter: 'closed' }
    })
  })

  it('reloads settings and clears UI persist cache on partial clear_data failure after DB purge commits', async () => {
    const registry = new UiPluginRegistry()
    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.partial',
        settings: {
          titleKey: 'Fixture Partial',
          schema: [{ key: 'customPath', type: 'string', labelKey: 'Custom Path', defaultValue: '' }]
        },
        setup() {}
      }),
      { enabled: true }
    )

    let settingsReads = 0
    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.list' || route === 'plugin.catalog') {
        return [
          {
            id: 'fixture.partial',
            version: '1.0.0',
            builtin: true,
            installState: 'installed-enabled',
            runtimeState: 'active',
            generation: 1,
            source: 'builtin',
            display: { displayName: 'Fixture Partial' },
            skills: [],
            mcpServers: []
          }
        ]
      }
      if (route === 'plugin.settings.get') {
        settingsReads += 1
        return settingsReads === 1 ? { customPath: '/stale/path' } : {}
      }
      if (route === 'plugin.clear_data') {
        emitIpcEvent('plugin.storage_cleared', { pluginId: 'fixture.partial', scope: 'data' })
        throw new Error('directory cleanup failed')
      }
      return undefined
    }) as typeof ipcApi.request)

    cacheService.setPersist('plugin.ui_persist_cache', {
      'fixture.partial': { filter: 'open' },
      'fixture.other': { filter: 'closed' }
    })

    render(<PluginSettingsDetail pluginId="fixture.partial" registry={registry} />)

    expect(await screen.findByDisplayValue('/stale/path')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /(clear data|清除数据)/i }))
    const confirmButtons = screen.getAllByRole('button', { name: /(clear data|清除数据)/i })
    fireEvent.click(confirmButtons[confirmButtons.length - 1])

    await waitFor(() => {
      expect(screen.getByRole('textbox')).toHaveValue('')
    })
    expect(cacheService.getPersist('plugin.ui_persist_cache')).toEqual({
      'fixture.other': { filter: 'closed' }
    })
  })

  it('keeps inert UI plugins inactive when plugin.list rejects or reports disabled, and activates only enabled plugins', async () => {
    const disabledSetup = vi.fn()
    const enabledSetup = vi.fn()
    const unregisterDisabled = uiPluginRegistry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.inert.disabled',
        setup: disabledSetup
      }),
      { enabled: false }
    )
    const unregisterEnabled = uiPluginRegistry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.inert.enabled',
        setup: enabledSetup
      }),
      { enabled: false }
    )

    try {
      // Rejected plugin.list leaves both inert
      vi.mocked(ipcApi.request).mockRejectedValueOnce(new Error('IPC unavailable'))
      const first = render(
        <CherryPluginUiHostProvider>
          <div>host</div>
        </CherryPluginUiHostProvider>
      )
      await waitFor(() => {
        expect(ipcApi.request).toHaveBeenCalledWith('plugin.list')
      })
      expect(disabledSetup).not.toHaveBeenCalled()
      expect(enabledSetup).not.toHaveBeenCalled()
      first.unmount()

      // Authoritative plugin.list activates only the enabled plugin
      vi.mocked(ipcApi.request).mockResolvedValueOnce([
        {
          id: 'fixture.inert.disabled',
          version: '1.0.0',
          builtin: true,
          installState: 'installed-disabled',
          runtimeState: 'dormant',
          generation: 0
        },
        {
          id: 'fixture.inert.enabled',
          version: '1.0.0',
          builtin: true,
          installState: 'installed-enabled',
          runtimeState: 'active',
          generation: 1
        }
      ] satisfies PluginDescriptorSummary[])

      const second = render(
        <CherryPluginUiHostProvider>
          <div>host</div>
        </CherryPluginUiHostProvider>
      )
      await waitFor(() => {
        expect(enabledSetup).toHaveBeenCalledTimes(1)
      })
      expect(disabledSetup).not.toHaveBeenCalled()
      expect(uiPluginRegistry.isEnabled('fixture.inert.enabled')).toBe(true)
      expect(uiPluginRegistry.isEnabled('fixture.inert.disabled')).toBe(false)
      second.unmount()
    } finally {
      unregisterDisabled.dispose()
      unregisterEnabled.dispose()
    }
  })

  it('does not persist 0 when clearing a number schema field, while persisting explicit 0', async () => {
    const registry = new UiPluginRegistry()
    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.number',
        settings: {
          titleKey: 'Fixture Number',
          schema: [{ key: 'maxRetries', type: 'number', labelKey: 'Max Retries', defaultValue: 10 }]
        },
        setup() {}
      }),
      { enabled: true }
    )

    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.list' || route === 'plugin.catalog') {
        return [
          {
            id: 'fixture.number',
            version: '1.0.0',
            builtin: true,
            installState: 'installed-enabled',
            runtimeState: 'active',
            generation: 1,
            source: 'builtin',
            display: { displayName: 'Fixture Number' },
            skills: [],
            mcpServers: []
          }
        ]
      }
      if (route === 'plugin.settings.get') {
        return { maxRetries: 10 }
      }
      return undefined
    }) as typeof ipcApi.request)

    render(<PluginSettingsDetail pluginId="fixture.number" registry={registry} />)

    const input = await screen.findByDisplayValue('10')
    expect(input).toBeInTheDocument()

    fireEvent.change(input, { target: { value: '' } })
    fireEvent.blur(input)
    expect(ipcApi.request).not.toHaveBeenCalledWith('plugin.settings.set', expect.anything())
    expect((input as HTMLInputElement).value).toBe('')

    fireEvent.change(input, { target: { value: '0' } })
    fireEvent.blur(input)
    await waitFor(() => {
      expect(ipcApi.request).toHaveBeenCalledWith('plugin.settings.set', {
        pluginId: 'fixture.number',
        key: 'maxRetries',
        value: 0
      })
    })
  })

  it('installs an external plugin via preview + confirm and renders Skills, MCP servers, Information, and Uninstall on detail page', async () => {
    const registry = new UiPluginRegistry()
    const installedItem = {
      id: 'cloudflare',
      version: '1.0.4',
      builtin: false,
      installState: 'installed-enabled' as const,
      runtimeState: 'active' as const,
      generation: 1,
      source: 'remote' as const,
      sourceUrl: 'https://example.com/cloudflare/skills',
      manifestSource: 'plugin.json',
      display: {
        displayName: 'Cloudflare',
        shortDescription: 'Official Cloudflare skills and docs MCP',
        developerName: 'Cloudflare, Inc.',
        category: 'Developer Tools',
        capabilities: ['Interactive', 'Write'],
        websiteUrl: 'https://developers.cloudflare.com'
      },
      skills: [{ id: 'wrangler', name: 'wrangler', description: 'Run Wrangler CLI', relativeDir: 'skills/wrangler' }],
      mcpServers: [
        {
          key: 'docs',
          name: 'Cloudflare',
          type: 'streamableHttp' as const,
          baseUrl: 'https://docs.mcp.cloudflare.com/mcp',
          sourceFile: 'mcp.json'
        }
      ],
      diagnostics: []
    }

    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.catalog') return []
      if (route === 'plugin.install.preview') {
        return {
          previewId: 'prev-1',
          pluginId: 'cloudflare',
          name: 'cloudflare',
          version: '1.0.4',
          digest: 'sha256:abc',
          source: 'remote',
          sourceUrl: 'https://example.com/cloudflare/skills',
          manifestSource: 'plugin.json',
          isUpgrade: false,
          existingVersion: null,
          display: installedItem.display,
          skills: installedItem.skills,
          mcpServers: installedItem.mcpServers,
          diagnostics: []
        }
      }
      if (route === 'plugin.install.confirm') return installedItem
      if (route === 'plugin.uninstall') return undefined
      if (route === 'plugin.settings.get') return {}
      return undefined
    }) as typeof ipcApi.request)

    const { unmount } = render(<PluginsSettings registry={registry} />)

    fireEvent.click(screen.getByRole('button', { name: /(install plugin|安装插件)/i }))
    const urlInput = await screen.findByPlaceholderText('https://example.com/owner/repo')
    fireEvent.change(urlInput, { target: { value: 'https://example.com/cloudflare/skills' } })
    fireEvent.click(screen.getByRole('button', { name: /(preview|预览)/i }))

    expect(await screen.findByText('Cloudflare, Inc.')).toBeInTheDocument()
    expect(screen.getByText('wrangler')).toBeInTheDocument()
    expect(screen.getByText('https://docs.mcp.cloudflare.com/mcp')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /^(install|安装)$/i }))
    await waitFor(() => {
      expect(ipcApi.request).toHaveBeenCalledWith('plugin.install.confirm', { previewId: 'prev-1' })
    })
    unmount()

    // Now render detail page for the installed external plugin
    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.catalog') return [installedItem]
      if (route === 'plugin.settings.get') return {}
      if (route === 'plugin.uninstall') return undefined
      return undefined
    }) as typeof ipcApi.request)

    render(<PluginSettingsDetail pluginId="cloudflare" registry={registry} />)

    expect(await screen.findByText('Developer Tools')).toBeInTheDocument()
    expect(screen.getAllByText('Cloudflare, Inc.').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('Skills (1)')).toBeInTheDocument()
    expect(screen.getByText('MCP Servers (1)')).toBeInTheDocument()
    expect(screen.getByText('Information')).toBeInTheDocument()
    expect(screen.getByText('wrangler')).toBeInTheDocument()
    expect(screen.getByText('https://docs.mcp.cloudflare.com/mcp')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /(uninstall|卸载)/i }))
    const confirmButtons = screen.getAllByRole('button', { name: /(uninstall|卸载)/i })
    fireEvent.click(confirmButtons[confirmButtons.length - 1])

    await waitFor(() => {
      expect(ipcApi.request).toHaveBeenCalledWith('plugin.uninstall', { pluginId: 'cloudflare' })
    })
    expect(navigateMock).toHaveBeenCalledWith({ to: '/settings/plugins' })
  })

  it('navigates when clicking a flat plugin list row and filters via search', async () => {
    const registry = new UiPluginRegistry()
    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.catalog') {
        return [
          {
            id: 'alpha-tools',
            version: '1.2.0',
            builtin: false,
            installState: 'installed-enabled',
            runtimeState: 'active',
            generation: 1,
            source: 'local',
            display: { displayName: 'Alpha Toolkit', shortDescription: 'Alpha description' },
            skills: [],
            mcpServers: [],
            diagnostics: []
          },
          {
            id: 'beta-tools',
            version: '0.9.0',
            builtin: false,
            installState: 'installed-enabled',
            runtimeState: 'active',
            generation: 1,
            source: 'local',
            display: { displayName: 'Beta Utilities', shortDescription: 'Beta description' },
            skills: [],
            mcpServers: [],
            diagnostics: []
          }
        ]
      }
      return undefined
    }) as typeof ipcApi.request)

    render(<PluginsSettings registry={registry} />)

    const alphaRow = await screen.findByRole('button', { name: 'Alpha Toolkit' })
    expect(screen.getByRole('button', { name: 'Beta Utilities' })).toBeInTheDocument()
    fireEvent.click(alphaRow)
    expect(navigateMock).toHaveBeenCalledWith({
      to: '/settings/plugins/$pluginId',
      params: { pluginId: 'alpha-tools' }
    })

    fireEvent.click(screen.getByRole('button', { name: /(search|搜索)/i }))
    const searchInput = await screen.findByRole('searchbox')
    fireEvent.change(searchInput, { target: { value: 'Beta' } })

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Alpha Toolkit' })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Beta Utilities' })).toBeInTheDocument()
    })
  })

  it('navigates from projected Skill and MCP rows in PluginSettingsDetail when IDs are present', async () => {
    const registry = new UiPluginRegistry()
    const itemWithIds = {
      id: 'acme-tools',
      version: '1.0.0',
      builtin: false,
      installState: 'installed-enabled' as const,
      runtimeState: 'active' as const,
      generation: 1,
      source: 'local' as const,
      display: { displayName: 'Acme Tools', shortDescription: 'Projected components' },
      skills: [
        {
          id: 'acme-lint',
          name: 'acme-lint',
          description: 'Run lint',
          relativeDir: 'skills/lint',
          installedSkillId: 'skill-row-1'
        }
      ],
      mcpServers: [
        {
          key: 'runner',
          name: 'Acme Runner',
          type: 'stdio' as const,
          command: 'node',
          args: ['server.js'],
          sourceFile: 'mcp.json',
          installedServerId: 'mcp-row-1'
        }
      ],
      diagnostics: []
    }

    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.catalog') return [itemWithIds]
      if (route === 'plugin.settings.get') return {}
      return undefined
    }) as typeof ipcApi.request)

    render(<PluginSettingsDetail pluginId="acme-tools" registry={registry} />)

    const skillRow = (await screen.findByText('acme-lint')).closest('[role="button"]')!
    expect(skillRow).toBeTruthy()
    fireEvent.click(skillRow)
    expect(navigateMock).toHaveBeenCalledWith({
      to: '/settings/skills/$skillId',
      params: { skillId: 'skill-row-1' }
    })

    const mcpRow = screen.getByText('Acme Runner').closest('[role="button"]')!
    expect(mcpRow).toBeTruthy()
    fireEvent.click(mcpRow)
    expect(navigateMock).toHaveBeenCalledWith({
      to: '/settings/mcp/settings/$serverId',
      params: { serverId: 'mcp-row-1' }
    })
  })

  it('filters catalog entries by Plugins, Skills, and MCP component tabs cleanly', async () => {
    const registry = new UiPluginRegistry()
    const user = userEvent.setup()
    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.catalog') {
        return [
          {
            id: 'builtin-helper',
            version: '1.0.0',
            builtin: true,
            installState: 'installed-enabled' as const,
            runtimeState: 'active' as const,
            generation: 1,
            source: 'builtin' as const,
            display: { displayName: 'Builtin Plugin' },
            skills: [{ id: 's1', name: 'Builtin Skill', relativeDir: 'skills/s1' }],
            mcpServers: [],
            diagnostics: []
          },
          {
            id: 'full-plugin',
            version: '1.2.0',
            builtin: false,
            installState: 'installed-enabled' as const,
            runtimeState: 'active' as const,
            generation: 1,
            source: 'remote' as const,
            manifestSource: 'plugin.json',
            display: { displayName: 'Full Bundle' },
            skills: [{ id: 's2', name: 'Bundled Skill', relativeDir: 'skills/s2' }],
            mcpServers: [{ key: 'm1', name: 'Bundled MCP', type: 'stdio' as const, sourceFile: 'mcp.json' }],
            diagnostics: []
          },
          {
            id: 'solo-skill',
            version: '0.1.0',
            builtin: false,
            installState: 'installed-enabled' as const,
            runtimeState: 'active' as const,
            generation: 1,
            source: 'archive' as const,
            manifestSource: 'SKILL.md',
            display: { displayName: 'Standalone Skill' },
            skills: [{ id: 'solo-skill', name: 'Solo Skill', relativeDir: '.' }],
            mcpServers: [],
            diagnostics: []
          },
          {
            id: 'skill-collection',
            version: '0.0.0',
            builtin: false,
            installState: 'installed-enabled' as const,
            runtimeState: 'active' as const,
            generation: 1,
            source: 'remote' as const,
            manifestSource: 'skills-collection',
            display: { displayName: 'Skill Pack' },
            skills: [{ id: 'pack-a', name: 'Pack A', relativeDir: 'skills/a' }],
            mcpServers: [],
            diagnostics: []
          },
          {
            id: 'standalone-dxt',
            version: '2.0.0',
            builtin: false,
            installState: 'installed-enabled' as const,
            runtimeState: 'active' as const,
            generation: 1,
            source: 'archive' as const,
            manifestSource: 'manifest.json',
            display: { displayName: 'DXT Server' },
            skills: [],
            mcpServers: [{ key: 'default', name: 'DXT Server', type: 'stdio' as const, sourceFile: 'manifest.json' }],
            diagnostics: []
          }
        ]
      }
      return undefined
    }) as typeof ipcApi.request)

    render(<PluginsSettings registry={registry} />)

    await screen.findByRole('button', { name: 'Standalone Skill' })
    expect(screen.getByRole('button', { name: 'Builtin Plugin' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Full Bundle' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Skill Pack' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'DXT Server' })).toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: /plugins|插件/i }))
    expect(screen.getByRole('button', { name: 'Builtin Plugin' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Full Bundle' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Standalone Skill' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Skill Pack' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'DXT Server' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: /skills|技能/i }))
    expect(screen.getByRole('button', { name: 'Builtin Plugin' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Full Bundle' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Standalone Skill' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Skill Pack' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'DXT Server' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: /^mcp$/i }))
    expect(screen.getByRole('button', { name: 'Full Bundle' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'DXT Server' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Builtin Plugin' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Standalone Skill' })).not.toBeInTheDocument()

    // Combine MCP tab with search yielding empty filtered state
    fireEvent.click(screen.getByRole('button', { name: /(search|搜索)/i }))
    const searchInput = await screen.findByRole('searchbox')
    fireEvent.change(searchInput, { target: { value: 'nonexistent-keyword' } })
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'DXT Server' })).not.toBeInTheDocument()
      expect(screen.getByText(/no results|没有结果|未找到/i)).toBeInTheDocument()
    })
  })

  it('toggles plugin enabled state from PluginSettingsDetail header and syncs registry', async () => {
    const registry = new UiPluginRegistry()
    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.toggle',
        settings: {
          titleKey: 'Fixture Toggle',
          schema: [{ key: 'flag', type: 'boolean', labelKey: 'Flag', defaultValue: true }]
        },
        setup() {}
      }),
      { enabled: true }
    )

    vi.mocked(ipcApi.request).mockImplementation((async (route: string, payload?: unknown) => {
      if (route === 'plugin.list' || route === 'plugin.catalog') {
        return [
          {
            id: 'fixture.toggle',
            version: '1.2.3',
            builtin: true,
            installState: 'installed-enabled',
            runtimeState: 'active',
            generation: 1,
            source: 'builtin',
            display: { displayName: 'Fixture Toggle' },
            skills: [],
            mcpServers: [],
            diagnostics: []
          }
        ]
      }
      if (route === 'plugin.settings.get') return {}
      if (route === 'plugin.set_enabled') {
        const { enabled } = payload as { enabled: boolean }
        return {
          id: 'fixture.toggle',
          version: '1.2.3',
          builtin: true,
          installState: enabled ? 'installed-enabled' : 'installed-disabled',
          runtimeState: enabled ? 'active' : 'disposed',
          generation: 2
        } satisfies PluginDescriptorSummary
      }
      return undefined
    }) as typeof ipcApi.request)

    render(<PluginSettingsDetail pluginId="fixture.toggle" registry={registry} />)

    const switches = await screen.findAllByRole('switch')
    const headerSwitch = switches[0]
    await waitFor(() => {
      expect(headerSwitch).toBeChecked()
    })

    fireEvent.click(headerSwitch)

    await waitFor(() => {
      expect(ipcApi.request).toHaveBeenCalledWith('plugin.set_enabled', {
        pluginId: 'fixture.toggle',
        enabled: false
      })
    })
    expect(registry.isEnabled('fixture.toggle')).toBe(false)
    expect(headerSwitch).not.toBeChecked()
  })

  it('renders grouped schema sections, picks directory via native dialog, and resets fields to default', async () => {
    const registry = new UiPluginRegistry()
    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.grouped',
        settings: {
          titleKey: 'Fixture Grouped',
          schema: [
            {
              key: 'branchPrefix',
              type: 'string',
              sectionKey: 'Section Alpha',
              inputKind: 'code',
              labelKey: 'Branch Prefix',
              defaultValue: 'cherry/'
            },
            {
              key: 'worktreeRoot',
              type: 'string',
              sectionKey: 'Section Beta',
              inputKind: 'directory',
              labelKey: 'Worktree Root',
              defaultValue: ''
            }
          ]
        },
        setup() {}
      }),
      { enabled: true }
    )

    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.list' || route === 'plugin.catalog') return []
      if (route === 'plugin.settings.get') return { branchPrefix: 'custom/' }
      if (route === 'file.select_folder') return '/Users/dev/worktrees'
      return undefined
    }) as typeof ipcApi.request)

    render(<PluginSettingsDetail pluginId="fixture.grouped" registry={registry} />)

    expect(await screen.findByText('Section Alpha')).toBeInTheDocument()
    expect(screen.getByText('Section Beta')).toBeInTheDocument()
    expect(await screen.findByDisplayValue('custom/')).toBeInTheDocument()

    const chooseDirBtn = screen.getByRole('button', { name: /(choose folder|选择目录)/i })
    fireEvent.click(chooseDirBtn)

    await waitFor(() => {
      expect(ipcApi.request).toHaveBeenCalledWith('file.select_folder', {})
      expect(ipcApi.request).toHaveBeenCalledWith('plugin.settings.set', {
        pluginId: 'fixture.grouped',
        key: 'worktreeRoot',
        value: '/Users/dev/worktrees'
      })
    })

    const resetBtn = screen.getAllByRole('button', { name: /(reset to default|恢复默认)/i })[0]
    fireEvent.click(resetBtn)

    await waitFor(() => {
      expect(ipcApi.request).toHaveBeenCalledWith('plugin.settings.set', {
        pluginId: 'fixture.grouped',
        key: 'branchPrefix',
        value: 'cherry/'
      })
    })
  })
})
