import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { PluginDescriptorSummary } from '@cherrystudio/plugin-sdk'
import { defineUiPlugin, UiPluginRegistry } from '@cherrystudio/plugin-sdk/ui'
import { cacheService } from '@data/CacheService'
import { CherryPluginUiHostProvider } from '@renderer/components/plugins/CherryPluginUiHostProvider'
import { ipcApi } from '@renderer/ipc'
import { clearPluginUiPersistCache, uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'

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

describe('PluginsSettings lifecycle sync and Clear Data', () => {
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
        emitIpcEvent('plugin.storage_cleared', { pluginId, scope: 'data' })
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
      if (route === 'plugin.settings.get') {
        settingsReads += 1
        return settingsReads === 1 ? { customPath: '/old/path' } : {}
      }
      if (route === 'plugin.clear_data') return undefined
      return undefined
    }) as typeof ipcApi.request)

    cacheService.setPersist('plugin.ui_persist_cache', {
      'plugin:fixture.detail:filter': 'open',
      'plugin:fixture.other:filter': 'closed'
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
      'plugin:fixture.other:filter': 'closed'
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
      if (route === 'plugin.list') {
        return [
          {
            id: 'fixture.toggle',
            version: '1.2.3',
            builtin: true,
            installState: 'installed-enabled',
            runtimeState: 'active',
            generation: 1
          }
        ] satisfies PluginDescriptorSummary[]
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
      if (route === 'plugin.list') return []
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
