import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import i18n from 'i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { PluginDescriptorSummary } from '@cherrystudio/plugin-sdk'
import { defineUiPlugin, UiPluginRegistry } from '@cherrystudio/plugin-sdk/ui'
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

describe('PluginsSettings lifecycle sync', () => {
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
        emitIpcEvent('plugin.storage_cleared', { pluginId, scope: 'cache' })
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
      if (route === 'plugin.list') {
        return [
          {
            id: 'fixture.remote',
            version: '1.0.0',
            builtin: true,
            installState: 'installed-enabled',
            runtimeState: 'active',
            generation: 1
          },
          {
            id: 'fixture.server-only',
            version: '1.0.0',
            builtin: false,
            installState: 'installed-enabled',
            runtimeState: 'active',
            generation: 1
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
      return undefined as any
    })

    try {
      render(<PluginsSettings registry={registry} />)

      expect(await screen.findByText('Fixture Remote')).toBeInTheDocument()
      expect(screen.getByText('Metadata-only description')).toBeInTheDocument()
      expect(screen.getByText('fixture.server-only')).toBeInTheDocument()
      expect(screen.queryByText('Orphan Ui Only')).not.toBeInTheDocument()

      const configureButtons = screen.getAllByRole('button', { name: /Configure/i })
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
      if (route === 'plugin.list') {
        return [
          {
            id: 'fixture.meta',
            version: '1.0.0',
            builtin: true,
            installState: 'installed-enabled',
            runtimeState: 'active',
            generation: 1
          }
        ]
      }
      return undefined as any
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
})
