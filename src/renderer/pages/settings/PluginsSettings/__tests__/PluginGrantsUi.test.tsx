import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { UiPluginRegistry } from '@cherrystudio/plugin-sdk/ui'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { PluginCatalogGrants, PluginCatalogItem, PluginInstallPreview } from '@shared/ipc/schemas/plugin'

import { InstallPluginDialog } from '../InstallPluginDialog'
import { PluginSettingsDetail } from '../PluginSettingsDetail'
import { PluginsSettings } from '../PluginsSettings'

const { navigateMock } = vi.hoisted(() => ({
  navigateMock: vi.fn()
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigateMock
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: vi.fn(),
    on: vi.fn(() => () => {})
  },
  useIpcOn: vi.fn()
}))

vi.mock('@renderer/services/plugins/uiPluginRegistry', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    bootstrapBuiltinUiPlugins: vi.fn()
  }
})

function makeCatalogItem(overrides: Partial<PluginCatalogItem> = {}): PluginCatalogItem {
  return {
    id: 'grants-demo',
    version: '1.0.0',
    builtin: false,
    installState: 'installed-enabled',
    runtimeState: 'active',
    generation: 1,
    source: 'local',
    sourceUrl: null,
    manifestSource: 'plugin.json',
    display: {
      displayName: 'Grants Demo',
      shortDescription: 'Demo plugin with runtime capability grants'
    },
    skills: [],
    mcpServers: [],
    grants: {
      grantedPermissions: ['cap.cache.get', 'cap.network.fetch'],
      pendingPermissions: ['cap.storage.kv.set'],
      grantedNetworkHosts: ['api.example.com'],
      pendingNetworkHosts: ['cdn.example.com'],
      grantedVersion: '1.0.0'
    },
    diagnostics: [],
    ...overrides
  }
}

describe('Plugin capability grants UI', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    await i18n.changeLanguage('en-US')
  })

  it('pre-selects declared permissions on fresh install preview and submits only user-checked permissions and hosts', async () => {
    const user = userEvent.setup()
    const onInstalled = vi.fn()
    const onOpenChange = vi.fn()

    const preview: PluginInstallPreview = {
      previewId: 'prev-fresh-1',
      pluginId: 'grants-demo',
      name: 'grants-demo',
      version: '1.0.0',
      digest: 'abc123',
      source: 'local',
      sourceUrl: null,
      manifestSource: 'plugin.json',
      isUpgrade: false,
      existingVersion: null,
      display: { displayName: 'Grants Demo' },
      skills: [],
      mcpServers: [],
      serverGrants: {
        requestedPermissions: ['cap.cache.get', 'cap.network.fetch'],
        requestedNetworkHosts: ['api.example.com', 'cdn.example.com'],
        addedPermissions: ['cap.cache.get', 'cap.network.fetch'],
        addedNetworkHosts: ['api.example.com', 'cdn.example.com']
      },
      diagnostics: []
    }
    const installed = makeCatalogItem({
      grants: {
        grantedPermissions: ['cap.cache.get'],
        pendingPermissions: ['cap.network.fetch'],
        grantedNetworkHosts: ['api.example.com'],
        pendingNetworkHosts: ['cdn.example.com'],
        grantedVersion: '1.0.0'
      }
    })

    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.install.preview') return preview
      if (route === 'plugin.install.confirm') return installed
      return undefined
    }) as typeof ipcApi.request)

    render(<InstallPluginDialog open onOpenChange={onOpenChange} onInstalled={onInstalled} />)

    await user.type(screen.getByPlaceholderText('https://example.com/owner/repo'), 'acme/grants-demo')
    await user.click(screen.getByRole('button', { name: 'Preview' }))

    const cacheCheckbox = await screen.findByRole('checkbox', { name: 'Read plugin cache' })
    const networkCheckbox = screen.getByRole('checkbox', { name: 'Perform outbound HTTP requests' })
    const apiHostCheckbox = screen.getByRole('checkbox', { name: 'api.example.com' })
    const cdnHostCheckbox = screen.getByRole('checkbox', { name: 'cdn.example.com' })

    expect(cacheCheckbox).toBeChecked()
    expect(networkCheckbox).toBeChecked()
    expect(apiHostCheckbox).toBeChecked()
    expect(cdnHostCheckbox).toBeChecked()

    await user.click(networkCheckbox)
    await user.click(cdnHostCheckbox)

    expect(networkCheckbox).not.toBeChecked()
    expect(cdnHostCheckbox).not.toBeChecked()

    await user.click(screen.getByRole('button', { name: 'Install' }))

    await waitFor(() => {
      expect(ipcApi.request).toHaveBeenCalledWith('plugin.install.confirm', {
        previewId: 'prev-fresh-1',
        approvedPermissions: ['cap.cache.get'],
        approvedNetworkHosts: ['api.example.com']
      })
    })
    expect(onInstalled).toHaveBeenCalledWith(installed)
  })

  it('leaves newly requested permissions and hosts unchecked on upgrade until explicitly opted in', async () => {
    const user = userEvent.setup()

    const preview: PluginInstallPreview = {
      previewId: 'prev-upgrade-1',
      pluginId: 'grants-demo',
      name: 'grants-demo',
      version: '2.0.0',
      digest: 'def456',
      source: 'local',
      sourceUrl: null,
      manifestSource: 'plugin.json',
      isUpgrade: true,
      existingVersion: '1.0.0',
      display: { displayName: 'Grants Demo' },
      skills: [],
      mcpServers: [],
      serverGrants: {
        requestedPermissions: ['cap.cache.get', 'cap.storage.kv.set'],
        requestedNetworkHosts: ['api.example.com', 'new.example.com'],
        addedPermissions: ['cap.storage.kv.set'],
        addedNetworkHosts: ['new.example.com']
      },
      diagnostics: []
    }
    const installed = makeCatalogItem({ version: '2.0.0' })

    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.install.preview') return preview
      if (route === 'plugin.install.confirm') return installed
      return undefined
    }) as typeof ipcApi.request)

    render(<InstallPluginDialog open onOpenChange={vi.fn()} onInstalled={vi.fn()} />)

    await user.type(screen.getByPlaceholderText('https://example.com/owner/repo'), 'acme/grants-demo')
    await user.click(screen.getByRole('button', { name: 'Preview' }))

    expect(await screen.findByText(/requests additional runtime capabilities/i)).toBeInTheDocument()

    const existingPerm = screen.getByRole('checkbox', { name: 'Read plugin cache' })
    const newPerm = screen.getByRole('checkbox', { name: 'Write key-value storage' })
    const existingHost = screen.getByRole('checkbox', { name: 'api.example.com' })
    const newHost = screen.getByRole('checkbox', { name: 'new.example.com' })

    expect(existingPerm).toBeChecked()
    expect(existingHost).toBeChecked()
    expect(newPerm).not.toBeChecked()
    expect(newHost).not.toBeChecked()

    await user.click(newPerm)
    expect(newPerm).toBeChecked()

    await user.click(screen.getByRole('button', { name: 'Update' }))

    await waitFor(() => {
      expect(ipcApi.request).toHaveBeenCalledWith('plugin.install.confirm', {
        previewId: 'prev-upgrade-1',
        approvedPermissions: ['cap.cache.get', 'cap.storage.kv.set'],
        approvedNetworkHosts: ['api.example.com']
      })
    })
  })

  it('toggles permissions and hosts live, revokes all on confirmation, and keeps prior state if IPC fails', async () => {
    const user = userEvent.setup()
    const errorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '')
    const successSpy = vi.spyOn(toast, 'success').mockImplementation(() => '')

    let currentGrants: PluginCatalogGrants = {
      grantedPermissions: ['cap.cache.get', 'cap.network.fetch'],
      pendingPermissions: ['cap.storage.kv.set'],
      grantedNetworkHosts: ['api.example.com'],
      pendingNetworkHosts: ['cdn.example.com'],
      grantedVersion: '1.0.0'
    }

    vi.mocked(ipcApi.request).mockImplementation((async (route: string, input?: unknown) => {
      if (route === 'plugin.catalog') return [makeCatalogItem({ grants: currentGrants })]
      if (route === 'plugin.settings.get') return {}
      if (route === 'plugin.grants.revoke') {
        const body = input as { permissions?: string[]; networkHosts?: string[] }
        const revokePerms = new Set(body.permissions ?? [])
        const revokeHosts = new Set(body.networkHosts ?? [])
        currentGrants = {
          grantedPermissions: currentGrants.grantedPermissions.filter((p) => !revokePerms.has(p)),
          pendingPermissions: [...new Set([...currentGrants.pendingPermissions, ...(body.permissions ?? [])])]
            .sort()
            .filter(Boolean) as PluginCatalogGrants['pendingPermissions'],
          grantedNetworkHosts: currentGrants.grantedNetworkHosts.filter((h) => !revokeHosts.has(h)),
          pendingNetworkHosts: [...new Set([...currentGrants.pendingNetworkHosts, ...(body.networkHosts ?? [])])]
            .sort()
            .filter(Boolean),
          grantedVersion: currentGrants.grantedVersion
        }
        return currentGrants
      }
      if (route === 'plugin.grants.set') {
        const body = input as { permissions: PluginCatalogGrants['grantedPermissions']; networkHosts?: string[] }
        if (body.permissions.includes('cap.storage.kv.set')) {
          throw new Error('IPC denied')
        }
        const allPerms = ['cap.cache.get', 'cap.network.fetch', 'cap.storage.kv.set'] as const
        const allHosts = ['api.example.com', 'cdn.example.com']
        const nextHosts = body.networkHosts ?? currentGrants.grantedNetworkHosts
        currentGrants = {
          grantedPermissions: body.permissions,
          pendingPermissions: allPerms.filter((p) => !body.permissions.includes(p)),
          grantedNetworkHosts: nextHosts,
          pendingNetworkHosts: allHosts.filter((h) => !nextHosts.includes(h)),
          grantedVersion: '1.0.0'
        }
        return currentGrants
      }
      return undefined
    }) as typeof ipcApi.request)

    render(<PluginSettingsDetail pluginId="grants-demo" registry={new UiPluginRegistry()} />)

    const cacheSwitch = await screen.findByRole('switch', { name: 'Read plugin cache' })
    const cdnHostSwitch = screen.getByRole('switch', { name: 'cdn.example.com' })

    expect(cacheSwitch).toBeChecked()
    expect(cdnHostSwitch).not.toBeChecked()
    expect(screen.getByText(/will remain blocked until approved/i)).toBeInTheDocument()

    // Revoke single permission
    await user.click(cacheSwitch)
    await waitFor(() => {
      expect(ipcApi.request).toHaveBeenCalledWith('plugin.grants.revoke', {
        pluginId: 'grants-demo',
        permissions: ['cap.cache.get']
      })
    })
    await waitFor(() => {
      expect(cacheSwitch).not.toBeChecked()
    })

    // Grant pending network host
    await user.click(cdnHostSwitch)
    await waitFor(() => {
      expect(ipcApi.request).toHaveBeenCalledWith('plugin.grants.set', {
        pluginId: 'grants-demo',
        permissions: ['cap.network.fetch'],
        networkHosts: ['api.example.com', 'cdn.example.com']
      })
    })
    await waitFor(() => {
      expect(cdnHostSwitch).toBeChecked()
    })

    // Failed grant call preserves previous checked state and shows error toast
    const pendingPermSwitch = screen.getByRole('switch', { name: 'Write key-value storage' })
    await user.click(pendingPermSwitch)
    await waitFor(() => {
      expect(errorSpy).toHaveBeenCalled()
    })
    expect(pendingPermSwitch).not.toBeChecked()

    // Revoke all granted permissions and hosts with confirmation
    await user.click(screen.getByRole('button', { name: 'Revoke All' }))
    const dialogButtons = screen.getAllByRole('button', { name: 'Revoke All' })
    await user.click(dialogButtons[dialogButtons.length - 1])

    await waitFor(() => {
      expect(ipcApi.request).toHaveBeenCalledWith('plugin.grants.revoke', {
        pluginId: 'grants-demo',
        permissions: ['cap.network.fetch'],
        networkHosts: ['api.example.com', 'cdn.example.com']
      })
    })
    expect(successSpy).toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Revoke All' })).not.toBeInTheDocument()
  })

  it('shows pending grants badge in plugin list only when an external plugin has unapproved entries', async () => {
    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.catalog') {
        return [
          makeCatalogItem({
            id: 'plugin.pending',
            display: { displayName: 'Needs Approval' }
          }),
          makeCatalogItem({
            id: 'plugin.approved',
            display: { displayName: 'Fully Approved' },
            grants: {
              grantedPermissions: ['cap.cache.get'],
              pendingPermissions: [],
              grantedNetworkHosts: [],
              pendingNetworkHosts: [],
              grantedVersion: '1.0.0'
            }
          })
        ]
      }
      return undefined
    }) as typeof ipcApi.request)

    render(<PluginsSettings registry={new UiPluginRegistry()} />)

    expect(await screen.findByText('Needs Approval')).toBeInTheDocument()
    expect(screen.getByText('2 Pending')).toBeInTheDocument()
    expect(screen.getByText('Fully Approved')).toBeInTheDocument()
  })
})
