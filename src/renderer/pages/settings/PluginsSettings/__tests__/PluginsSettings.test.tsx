import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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
import { toast } from '@renderer/services/toast'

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

vi.mock('@renderer/ipc/ipcApi', () => ({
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
})

describe('PluginSettingsDetail settings synchronization', () => {
  const pluginId = 'fixture.settings'
  const otherId = 'fixture.other'
  const settingsChanged = 'plugin.settings_changed'
  const reads = () => vi.mocked(ipcApi.request).mock.calls.filter(([route]) => route === 'plugin.settings.get')
  const saves = () => vi.mocked(ipcApi.request).mock.calls.filter(([route]) => route === 'plugin.settings.set')
  const save = (key: string, value: unknown) => ['plugin.settings.set', { pluginId, key, value }]
  const pathInput = () => screen.getByPlaceholderText<HTMLInputElement>('Path input')
  const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
  const notify = (id = pluginId) => act(async () => emitIpcEvent(settingsChanged, { pluginId: id }))

  async function openSettings(
    initial: Record<string, unknown> = { path: 'stored' },
    firstRead?: () => Promise<Record<string, unknown>>
  ) {
    const registry = new UiPluginRegistry()
    for (const id of [pluginId, otherId]) {
      registry.registerPlugin(
        defineUiPlugin({
          id,
          settings: {
            titleKey: id,
            schema: [
              { key: 'path', type: 'string', labelKey: 'Path', placeholderKey: 'Path input', defaultValue: 'default' },
              { key: 'retries', type: 'number', labelKey: 'Retries', defaultValue: 10 },
              { key: 'enabled', type: 'boolean', labelKey: 'Enabled', defaultValue: false },
              {
                key: 'mode',
                type: 'select',
                labelKey: 'Mode',
                defaultValue: 'normal',
                options: [
                  { value: 'normal', labelKey: 'Normal' },
                  { value: 'strict', labelKey: 'Strict' }
                ]
              }
            ]
          },
          setup() {}
        }),
        { enabled: true }
      )
    }
    const get = vi.fn<(input: { pluginId: string }) => Promise<Record<string, unknown>>>().mockResolvedValue(initial)
    if (firstRead) get.mockImplementationOnce(firstRead)
    const set = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    vi.mocked(ipcApi.request).mockImplementation(((route: string, input: { pluginId: string }) => {
      if (route === 'plugin.settings.get') return get(input)
      if (route === 'plugin.settings.set') return set()
      return Promise.resolve([])
    }) as typeof ipcApi.request)
    const view = render(<PluginSettingsDetail pluginId={pluginId} registry={registry} />)
    await act(async () => {})
    return {
      ...view,
      get,
      set,
      switchPlugin: (id: string) => view.rerender(<PluginSettingsDetail pluginId={id} registry={registry} />)
    }
  }

  beforeEach(async () => {
    vi.clearAllMocks()
    listeners.clear()
    await i18n.changeLanguage('en-US')
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('refreshes only the matching detail, including its own save echo, and never saves on a read or untouched blur', async () => {
    vi.useRealTimers()
    const { get, set } = await openSettings()
    const user = userEvent.setup()
    const input = pathInput()
    await user.click(input)

    get.mockResolvedValue({ path: 'remote', retries: 4 })
    await notify(otherId)
    expect(reads()).toEqual([['plugin.settings.get', { pluginId }]])
    expect(input).toHaveValue('stored')

    await notify()
    expect(input).toHaveValue('remote')
    expect(input).toHaveFocus()
    expect(screen.getByRole('spinbutton')).toHaveValue(4)
    await user.tab()
    expect(saves()).toEqual([])

    set.mockImplementationOnce(async () => {
      get.mockResolvedValue({ path: '', retries: 4 })
      emitIpcEvent(settingsChanged, { pluginId })
    })
    await user.clear(input)
    await user.tab()
    expect(input).toHaveValue('')
    expect(reads()).toEqual(Array.from({ length: 3 }, () => ['plugin.settings.get', { pluginId }]))
    expect(saves()).toEqual([save('path', '')])
  })

  it('keeps the latest snapshot through out-of-order reads and failures, and uses defaults after data is cleared', async () => {
    const { get } = await openSettings({ path: 'stored', retries: 3 })
    const oldRead = Promise.withResolvers<Record<string, unknown>>()
    get.mockReturnValueOnce(oldRead.promise).mockResolvedValueOnce({ path: 'newest' })
    await notify()
    expect(pathInput()).toHaveValue('stored')
    await notify()
    expect(pathInput()).toHaveValue('newest')
    expect(screen.getByRole('spinbutton')).toHaveValue(10)

    get.mockRejectedValueOnce(new Error('read failed'))
    await notify()
    await act(async () => oldRead.resolve({ path: 'stale', retries: 7 }))
    expect(pathInput()).toHaveValue('newest')
    expect(screen.getByRole('spinbutton')).toHaveValue(10)

    get.mockResolvedValue({})
    await act(async () => {
      emitIpcEvent('plugin.storage_cleared', { pluginId: otherId, scope: 'data' })
      emitIpcEvent('plugin.storage_cleared', { pluginId, scope: 'cache' })
    })
    expect(pathInput()).toHaveValue('newest')
    await act(async () => emitIpcEvent('plugin.storage_cleared', { pluginId, scope: 'data' }))
    expect(pathInput()).toHaveValue('default')
    expect(reads()).toEqual(Array.from({ length: 5 }, () => ['plugin.settings.get', { pluginId }]))
    expect(saves()).toEqual([])
  })

  it('handles a save notification during the initial read without restoring the old snapshot', async () => {
    const initialRead = Promise.withResolvers<Record<string, unknown>>()
    await openSettings({ path: 'newly saved' }, () => {
      emitIpcEvent(settingsChanged, { pluginId })
      return initialRead.promise
    })
    expect(pathInput()).toHaveValue('newly saved')
    await act(async () => initialRead.resolve({ path: 'old initial data' }))
    expect(pathInput()).toHaveValue('newly saved')
    expect(reads()).toEqual(Array.from({ length: 2 }, () => ['plugin.settings.get', { pluginId }]))
    expect(saves()).toEqual([])
  })

  it('discards late reads, failed saves and pending drafts on plugin switch or unmount', async () => {
    const { get, set, switchPlugin, unmount } = await openSettings()
    const oldRead = Promise.withResolvers<Record<string, unknown>>()
    const newRead = Promise.withResolvers<Record<string, unknown>>()
    const oldSave = Promise.withResolvers<void>()
    get.mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(newRead.promise)
    set.mockReturnValueOnce(oldSave.promise)

    fireEvent.change(pathInput(), { target: { value: 'sent' } })
    await tick(250)
    fireEvent.change(pathInput(), { target: { value: 'unsent' } })
    await notify()
    const oldInput = pathInput()
    switchPlugin(otherId)
    expect(oldInput).not.toBeInTheDocument()
    expect(pathInput()).toHaveValue('default')
    await act(async () => newRead.resolve({ path: 'other stored' }))
    await act(async () => {
      oldRead.resolve({ path: 'wrong plugin' })
      oldSave.reject(new Error('old save failed'))
    })
    await tick(250)
    expect(pathInput()).toHaveValue('other stored')
    expect(saves()).toEqual([save('path', 'sent')])

    const unmountedRead = Promise.withResolvers<Record<string, unknown>>()
    get.mockReturnValueOnce(unmountedRead.promise)
    await notify(otherId)
    fireEvent.change(pathInput(), { target: { value: 'discard on unmount' } })
    unmount()
    await notify(otherId)
    await act(async () => unmountedRead.resolve({ path: 'unmounted' }))
    await tick(250)
    expect(reads()).toEqual([
      ['plugin.settings.get', { pluginId }],
      ['plugin.settings.get', { pluginId }],
      ['plugin.settings.get', { pluginId: otherId }],
      ['plugin.settings.get', { pluginId: otherId }]
    ])
    expect(saves()).toEqual([save('path', 'sent')])
  })

  it.each(['timer', 'blur'] as const)(
    'keeps text, focus and selection during a refresh and commits once on %s',
    async (commit) => {
      const { get } = await openSettings()
      const input = pathInput()
      act(() => input.focus())
      fireEvent.change(input, { target: { value: 'local draft' } })
      input.setSelectionRange(2, 5)

      await tick(150)
      get.mockResolvedValue({ path: 'remote', retries: 8 })
      await notify()
      expect(input).toHaveValue('local draft')
      expect(input).toHaveFocus()
      expect([input.selectionStart, input.selectionEnd]).toEqual([2, 5])
      expect(screen.getByRole('spinbutton')).toHaveValue(8)
      expect(saves()).toEqual([])

      if (commit === 'timer') {
        await tick(99)
        expect(saves()).toEqual([])
        await tick(1)
      } else {
        act(() => input.blur())
      }
      expect(saves()).toEqual([save('path', 'local draft')])
      await tick(250)
      act(() => input.blur())
      expect(saves()).toEqual([save('path', 'local draft')])
    }
  )

  it.each(['timer', 'blur'] as const)(
    'consumes a pending draft without a write on %s when the refreshed value matches',
    async (commit) => {
      const { get } = await openSettings()
      const input = pathInput()
      act(() => input.focus())
      fireEvent.change(input, { target: { value: 'shared' } })
      get.mockResolvedValue({ path: 'shared' })
      await notify()
      if (commit === 'blur') act(() => input.blur())
      await tick(250)
      act(() => input.blur())
      expect(input).toHaveValue('shared')
      expect(saves()).toEqual([])
    }
  )

  it.each(['blur without a new edit', 'edit again'] as const)(
    'preserves an auto-saved draft when a remote value arrives before %s',
    async (action) => {
      const { get } = await openSettings()
      const input = pathInput()
      act(() => input.focus())
      fireEvent.change(input, { target: { value: 'first edit' } })
      await tick(250)
      expect(saves()).toEqual([save('path', 'first edit')])
      get.mockResolvedValue({ path: 'later remote value' })
      await notify()
      expect(input).toHaveValue('first edit')

      if (action === 'edit again') {
        fireEvent.change(input, { target: { value: 'second edit' } })
        await tick(250)
        expect(saves()).toEqual([save('path', 'first edit'), save('path', 'second edit')])
      } else {
        act(() => input.blur())
        expect(input).toHaveValue('later remote value')
        expect(saves()).toEqual([save('path', 'first edit')])
      }
    }
  )

  it('rolls back a rejected optimistic write and reconciles with the current stored settings', async () => {
    const { get, set } = await openSettings({})
    const pendingSave = Promise.withResolvers<void>()
    const refresh = Promise.withResolvers<Record<string, unknown>>()
    set.mockReturnValueOnce(pendingSave.promise)
    get.mockReturnValueOnce(refresh.promise)
    const input = pathInput()
    act(() => input.focus())
    fireEvent.change(input, { target: { value: 'rejected' } })
    act(() => input.blur())
    expect(input).toHaveValue('rejected')

    await act(async () => pendingSave.reject(new Error('save failed')))
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(input).toHaveValue('default')
    await act(async () => refresh.resolve({ path: 'actual stored value' }))
    expect(input).toHaveValue('actual stored value')
    expect(reads()).toEqual(Array.from({ length: 2 }, () => ['plugin.settings.get', { pluginId }]))
    expect(saves()).toEqual([save('path', 'rejected')])
  })

  it('keeps a newer successful value when an older same-key write rejects', async () => {
    const { get, set } = await openSettings()
    const oldSave = Promise.withResolvers<void>()
    const refresh = Promise.withResolvers<Record<string, unknown>>()
    set.mockReturnValueOnce(oldSave.promise)
    get.mockReturnValueOnce(refresh.promise)
    const input = pathInput()
    for (const value of ['will fail', 'success']) {
      act(() => input.focus())
      fireEvent.change(input, { target: { value } })
      act(() => input.blur())
    }
    expect(input).toHaveValue('success')

    await act(async () => oldSave.reject(new Error('old save failed')))
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(input).toHaveValue('success')
    await act(async () => refresh.resolve({ path: 'success' }))
    expect(input).toHaveValue('success')
    expect(reads()).toEqual(Array.from({ length: 2 }, () => ['plugin.settings.get', { pluginId }]))
    expect(saves()).toEqual([save('path', 'will fail'), save('path', 'success')])
  })

  it('keeps a number blank on blur after auto-saving in the same edit', async () => {
    await openSettings({ retries: 10 })
    const input = screen.getByRole('spinbutton')
    expect(input).toHaveValue(10)
    act(() => input.focus())
    fireEvent.change(input, { target: { value: '12' } })
    await tick(320)
    expect(input).toHaveFocus()
    expect(saves()).toEqual([save('retries', 12)])

    fireEvent.change(input, { target: { value: '' } })
    act(() => input.blur())
    expect(input).toHaveValue(null)
    expect(saves()).toEqual([save('retries', 12)])
  })

  it('saves switches and selects directly and uses a refreshed value when a blank number loses focus', async () => {
    vi.useRealTimers()
    const { get } = await openSettings()
    const user = userEvent.setup()
    const input = screen.getByRole('spinbutton')
    await user.clear(input)
    get.mockResolvedValue({ retries: 6 })
    await notify()
    expect(input).toHaveValue(null)
    await user.tab()
    expect(input).toHaveValue(6)
    expect(saves()).toEqual([])

    await user.click(screen.getByRole('switch', { name: '' }))
    await user.click(screen.getByRole('button', { name: 'Strict' }))
    expect(saves()).toEqual([save('enabled', true), save('mode', 'strict')])
  })
})
