import { act, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { PluginDescriptorSummary } from '@cherrystudio/plugin-sdk'
import { defineUiPlugin, UiPluginRegistry } from '@cherrystudio/plugin-sdk/ui'
import { cacheService } from '@data/CacheService'
import { CherryPluginUiHostProvider } from '@renderer/components/plugins/CherryPluginUiHostProvider'
import { ipcApi } from '@renderer/ipc'
import { clearPluginUiPersistCache, uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'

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
  beforeEach(() => {
    vi.clearAllMocks()
    listeners.clear()
    cacheService.setPersist('plugin.ui_persist_cache', {})
  })

  it('purges only target plugin keys from plugin.ui_persist_cache', () => {
    cacheService.setPersist('plugin.ui_persist_cache', {
      'plugin:fixture.a:tab': 'files',
      'plugin:fixture.a:draft': 'hello',
      'plugin:fixture.b:tab': 'issues'
    })

    clearPluginUiPersistCache('fixture.a')

    expect(cacheService.getPersist('plugin.ui_persist_cache')).toEqual({
      'plugin:fixture.b:tab': 'issues'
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
      [`plugin:${pluginId}:view`]: 'split',
      'plugin:fixture.other:view': 'list'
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
        'plugin:fixture.other:view': 'list'
      })

      unmount()
    } finally {
      unregister.dispose()
    }
  })

  it('updates PluginsSettings switch when plugin.state_changed arrives from another window', async () => {
    const registry = new UiPluginRegistry()
    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.remote',
        settings: { titleKey: 'Fixture Remote' },
        setup() {}
      }),
      { enabled: true }
    )

    vi.mocked(ipcApi.request).mockResolvedValue([
      {
        id: 'fixture.remote',
        version: '1.0.0',
        builtin: true,
        installState: 'installed-enabled',
        runtimeState: 'active',
        generation: 1
      }
    ])

    render(<PluginsSettings registry={registry} />)

    const toggle = await screen.findByRole('switch')
    expect(toggle).toBeChecked()

    act(() => {
      emitIpcEvent('plugin.state_changed', {
        id: 'fixture.remote',
        version: '1.0.0',
        builtin: true,
        installState: 'installed-disabled',
        runtimeState: 'disposed',
        generation: 2
      } satisfies PluginDescriptorSummary)
    })

    await waitFor(() => {
      expect(toggle).not.toBeChecked()
    })
  })
})
