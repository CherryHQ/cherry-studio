import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { Activity, type ReactElement, useEffect, useEffectEvent } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { PluginDescriptorSummary } from '@cherrystudio/plugin-sdk'
import type * as CherryUi from '@cherrystudio/ui'
import { cacheService } from '@data/CacheService'
import { ExtensionsProvider } from '@renderer/components/extensions/ExtensionsContext'
import { CherryPluginUiHostProvider } from '@renderer/components/plugins/CherryPluginUiHostProvider'
import { useWindowRuntime } from '@renderer/hooks/useWindowRuntime'
import { ipcApi } from '@renderer/ipc'
import {
  readPluginUiPersistCacheValue,
  setPluginUiPersistCacheValue
} from '@renderer/services/plugins/pluginUiPersistCache'
import {
  attachPluginI18nBridge,
  clearPluginUiPersistCache,
  uiPluginRegistry,
  UiPluginRegistry
} from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import { defineUiPlugin } from '@renderer/utils/pluginUi'
import type { ComponentChange, McpComponentAccess, McpServer } from '@shared/data/types/mcpServer'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'

import { ExtensionsLayout } from '../../ExtensionsLayout'
import { PluginSettingsDetail } from '../PluginSettingsDetail'
import { PluginsSettings } from '../PluginsSettings'

const { navigateMock, listeners, refetchSkillsMock } = vi.hoisted(() => ({
  navigateMock: vi.fn(),
  listeners: new Map<string, Set<(payload: unknown) => void>>(),
  refetchSkillsMock: vi.fn()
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

vi.mock('@renderer/components/VirtualList', () => ({
  DynamicVirtualList: ({ list, children, className, getItemKey, role, scrollerProps }: any) => (
    <div role={role} aria-label={scrollerProps?.['aria-label']} className={className}>
      {list.map((item: unknown, index: number) => (
        <div key={getItemKey ? getItemKey(index) : index}>{children(item, index)}</div>
      ))}
    </div>
  )
}))

vi.mock('@tanstack/react-router', () => ({
  Outlet: () => <PluginSettingsDetail pluginId="cherry.github" />,
  useLocation: () => ({ pathname: '/app/marketplace/plugins/cherry.github' }),
  useSearch: () => ({}),
  useNavigate: () => navigateMock
}))

const saveAccess = vi.fn()
vi.mock('@renderer/data/hooks/useDataApi', async () => {
  const { useState } = await import('react')
  return {
    useMutation: () => ({ trigger: saveAccess }),
    useQuery: (path: string) => {
      const [data, mutate] = useState<McpComponentAccess>({
        disabledSkills: [],
        servers: { knowledge: { enabled: true, toolSettings: { kb_manage: { autoApprove: false } } } }
      })
      return path.startsWith('/mcp-access') ? { data, mutate } : { data: [], refetch: refetchSkillsMock }
    },
    useDataChange: vi.fn(),
    useWriteCache: () => vi.fn(),
    useInvalidateCache: () => vi.fn()
  }
})

const mcpServers = vi.hoisted(() => ({ current: [] as McpServer[] }))
vi.mock('@renderer/hooks/useMcpServer', () => ({
  useMcpServers: () => ({
    mcpServers: mcpServers.current,
    isLoading: false,
    addMcpServer: vi.fn(),
    reorderMcpServers: vi.fn()
  }),
  useMcpServerMutations: () => ({ updateMcpServer: vi.fn(), deleteMcpServer: vi.fn() })
}))

vi.mock('../../mcp/McpServerCard', () => ({
  default: ({ displayName, description }: { displayName: string; description?: string }) => (
    <div data-testid="mcp-server-row">
      {displayName} {description}
    </div>
  )
}))
vi.mock('../../mcp/McpProtocolInstalls', () => ({ McpProtocolInstalls: () => null }))

vi.mock('@renderer/hooks/useSkills', () => ({
  useInvalidateSkills: () => vi.fn(),
  useSkillInstall: () => ({ install: vi.fn() })
}))

vi.mock('@renderer/hooks/useSkillLauncher', () => ({
  SkillLauncherProvider: ({ children }: { children: ReactElement }) => children,
  useSkillLauncher: () => vi.fn()
}))

vi.mock('@renderer/components/extensions/AddCustomMcpDialog', () => ({
  AddCustomMcpDialog: () => null
}))

vi.mock('@renderer/components/extensions/AddSubscriptionDialog', () => ({
  AddSubscriptionDialog: () => null
}))

vi.mock('@renderer/components/resourceCatalog/dialogs/skill', () => ({
  SkillMarketplaceDialog: () => null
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
    const onEvent = useEffectEvent(listener)
    useEffect(() => {
      const bucket = listeners.get(event) ?? new Set()
      bucket.add(onEvent)
      listeners.set(event, bucket)
      return () => {
        bucket.delete(onEvent)
      }
    }, [event])
  }
}))

function renderWithSWR(ui: ReactElement, cache: Map<string, unknown> = new Map()) {
  return render(<SWRConfig value={{ provider: () => cache as any, dedupingInterval: 0 }}>{ui}</SWRConfig>)
}

function emitIpcEvent(event: string, payload: unknown): void {
  for (const listener of listeners.get(event) ?? []) {
    listener(payload)
  }
}

describe('PluginsSettings lifecycle sync and Clear Data', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    listeners.clear()
    refetchSkillsMock.mockReset()
    cacheService.setPersist('plugin.ui_persist_cache', {})
    await i18n.changeLanguage('en-US')
  })

  it('shows a busy update in settings and retries the approved version without downloading it again', async () => {
    const user = userEvent.setup()
    const base = { version: '1.0.0', digest: 'f'.repeat(128) }
    let updated = false
    const pluginId = 'cherry.github'
    const item = () => ({
      id: pluginId,
      version: updated ? '1.1.0' : base.version,
      builtin: false,
      installState: 'installed-enabled',
      runtimeState: 'active',
      generation: updated ? 2 : 1,
      source: 'remote',
      display: { displayName: 'GitHub' },
      skills: [],
      mcpServers: [],
      official: {
        digest: updated ? 'a'.repeat(128) : base.digest,
        hostAccess: ['agent.context.provide'],
        denied: ['agent.context.provide'],
        pending: updated ? undefined : { version: '1.1.0', timing: 'busy' }
      }
    })
    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.catalog') return [item()]
      if (route === 'plugin.get') return item()
      if (route === 'plugin.official.retry_update') {
        updated = true
        return item()
      }
      if (route === 'plugin.settings.get') return { generation: 1, values: {} }
      return undefined
    }) as typeof ipcApi.request)
    const list = renderWithSWR(<PluginsSettings registry={new UiPluginRegistry()} />)
    expect(await screen.findByText(/Update pending.*1\.1\.0/)).toBeVisible()
    expect(screen.getByText('v1.0.0')).toBeVisible()
    list.unmount()
    renderWithSWR(<PluginSettingsDetail pluginId={pluginId} registry={new UiPluginRegistry()} />)
    expect(await screen.findByText(/Update pending.*1\.1\.0/)).toBeVisible()
    expect(screen.getByText(/Close plugin pages/)).toBeVisible()
    expect(screen.queryByRole('switch', { name: 'Provide context to the agent' })).not.toBeInTheDocument()
    const permissionsToggle = screen.getByRole('button', { name: /Requested host access/ })
    expect(permissionsToggle).toHaveAttribute('aria-expanded', 'false')
    expect(permissionsToggle).toHaveTextContent('0/1')
    await user.click(permissionsToggle)
    const access = screen.getByRole('switch', { name: 'Provide context to the agent' })
    expect(access).not.toBeChecked()
    await user.click(access)
    expect(ipcApi.request).toHaveBeenCalledWith('plugin.official.set_access', {
      pluginId,
      ...base,
      key: 'agent.context.provide',
      allowed: true
    })
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(ipcApi.request).toHaveBeenCalledWith('plugin.official.retry_update', { pluginId, version: '1.1.0', base })
    await waitFor(() => expect(screen.queryByText(/Update pending/)).toBeNull())
    expect(ipcApi.request).not.toHaveBeenCalledWith('plugin.official.preview_update', expect.anything())
  })

  it('places plugin preferences and tools ahead of collapsed host permissions at the bottom', async () => {
    const user = userEvent.setup()
    const pluginId = 'cherry.git'
    const registry = new UiPluginRegistry()
    registry.registerPlugin(
      defineUiPlugin({
        id: pluginId,
        settings: {
          titleKey: 'Git',
          schema: [
            {
              key: 'worktree.branchPrefix',
              type: 'string',
              sectionKey: 'Preferences',
              labelKey: 'Branch Prefix',
              defaultValue: 'cherry/'
            }
          ]
        },
        setup() {}
      }),
      { enabled: true }
    )
    const item = {
      id: pluginId,
      version: '1.2.2',
      builtin: false,
      installState: 'installed-enabled',
      runtimeState: 'active',
      generation: 1,
      source: 'remote',
      display: { displayName: 'Git', developerName: 'CherryHQ' },
      skills: [{ id: 'git-review', name: 'Git Review', relativeDir: 'git-review' }],
      mcpServers: [
        {
          key: 'mcp-git',
          name: 'git',
          type: 'stdio',
          command: 'git-mcp',
          sourceFile: 'mcp.json'
        }
      ],
      official: {
        digest: 'f'.repeat(128),
        hostAccess: ['workspace.list', 'model.generate'],
        denied: ['model.generate']
      }
    }
    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.get') return item
      if (route === 'plugin.settings.get') return { generation: 1, values: { 'worktree.branchPrefix': 'cherry/' } }
      return undefined
    }) as typeof ipcApi.request)

    renderWithSWR(<PluginSettingsDetail pluginId={pluginId} registry={registry} />)

    const preferencesHeading = await screen.findByText('Preferences')
    const skillsHeading = screen.getByText('Skills (1)')
    const mcpHeading = screen.getByText('MCP Servers (1)')
    const infoHeading = screen.getByText('Information')
    const permissionsToggle = screen.getByRole('button', { name: /Requested host access/ })

    expect(permissionsToggle).toHaveAttribute('aria-expanded', 'false')
    expect(permissionsToggle).toHaveTextContent('1/2')
    expect(screen.queryByRole('switch', { name: 'List workspaces' })).not.toBeInTheDocument()

    expect(preferencesHeading.compareDocumentPosition(skillsHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(skillsHeading.compareDocumentPosition(mcpHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(mcpHeading.compareDocumentPosition(permissionsToggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(permissionsToggle.compareDocumentPosition(infoHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    await user.click(permissionsToggle)
    expect(permissionsToggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('switch', { name: 'List workspaces' })).toBeChecked()
    expect(screen.getByRole('switch', { name: 'Send text to your default or quick model' })).not.toBeChecked()
  })

  it('keeps a pending update from another window when an older read of the same version finishes late', async () => {
    const pluginId = 'cherry.github'
    const current = {
      id: pluginId,
      version: '1.0.0',
      builtin: false,
      installState: 'installed-enabled',
      runtimeState: 'active',
      display: { displayName: 'GitHub' },
      skills: [],
      mcpServers: [],
      official: { digest: 'f'.repeat(128), hostAccess: [], denied: [] }
    }
    const stale = Promise.withResolvers<typeof current>()
    let reads = 0
    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.settings.get') return { generation: 1, values: {} }
      if (route === 'plugin.get') {
        reads++
        if (reads === 1) return current
        if (reads === 2) return stale.promise
        return { ...current, official: { ...current.official, pending: { version: '1.1.0', timing: 'restart' } } }
      }
      return undefined
    }) as typeof ipcApi.request)
    renderWithSWR(<PluginSettingsDetail pluginId={pluginId} registry={new UiPluginRegistry()} />)
    expect(await screen.findByRole('button', { name: 'Check for updates' })).toBeVisible()
    const changed = () =>
      emitIpcEvent('plugin.state_changed', {
        id: pluginId,
        version: current.version,
        installState: current.installState,
        runtimeState: current.runtimeState
      })
    await act(async () => {
      changed()
      changed()
    })
    expect(await screen.findByText(/Update pending.*1\.1\.0/)).toBeVisible()
    await act(async () => stale.resolve(current))
    expect(screen.getByText(/Restart Cherry Studio/)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Check for updates' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Restart now' }))
    expect(ipcApi.request).toHaveBeenCalledWith('app.relaunch')
  })

  it('shows a disabled official plugin without loading its UI or resuming a bundled setup card', async () => {
    const user = userEvent.setup()
    const item = {
      id: 'cherry.github',
      version: '1.0.0',
      builtin: false,
      installState: 'installed-disabled',
      runtimeState: 'dormant',
      generation: 0,
      source: 'remote',
      display: { displayName: 'GitHub' },
      skills: [],
      mcpServers: []
    }
    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.list' || route === 'plugin.catalog') return [item]
      if (route === 'plugin.get') return item
      if (route === 'plugin.set_enabled')
        return { ...item, installState: 'installed-enabled', runtimeState: 'active', generation: 1 }
      if (route === 'plugin.settings.get') return { generation: 1, values: {} }
      return undefined
    }) as typeof ipcApi.request)

    renderWithSWR(
      <CherryPluginUiHostProvider>
        <ExtensionsLayout />
      </CherryPluginUiHostProvider>
    )
    const toggle = await screen.findByRole('switch', { name: 'GitHub' })
    expect(toggle).not.toBeChecked()
    expect(screen.queryByLabelText('gh CLI Docs')).toBeNull()
    expect(ipcApi.request).not.toHaveBeenCalledWith('plugin.ui_manifest', expect.anything())
    await user.click(toggle)
    expect(ipcApi.request).toHaveBeenCalledWith('plugin.set_enabled', { pluginId: 'cherry.github', enabled: true })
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
        <ExtensionsProvider>
          <CherryPluginUiHostProvider>
            <div>host</div>
          </CherryPluginUiHostProvider>
        </ExtensionsProvider>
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
      expect(refetchSkillsMock).toHaveBeenCalledTimes(1)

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
        emitIpcEvent('plugin.storage_cleared', { pluginId, scope: 'data', generation: 1 })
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
    const locale = Promise.withResolvers<Record<string, string>>()
    registry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.remote',
        i18n: {
          loaders: { 'en-us': () => locale.promise }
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
            display: { displayName: 'Catalog name' },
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
      renderWithSWR(<PluginsSettings registry={registry} />)

      expect(await screen.findByText('Catalog name')).toBeInTheDocument()
      locale.resolve({ 'plugin.title': 'Fixture Remote', 'plugin.desc': 'Metadata-only description' })
      expect(await screen.findByText('Fixture Remote')).toBeInTheDocument()
      expect(screen.getByText('Metadata-only description')).toBeInTheDocument()
      expect(screen.getByText('fixture.server-only')).toBeInTheDocument()
      expect(screen.queryByText('Orphan Ui Only')).not.toBeInTheDocument()

      const user = userEvent.setup()
      await user.click(screen.getByRole('button', { name: 'More: Fixture Remote' }))
      await user.click(await screen.findByRole('menuitem', { name: 'Configure' }))
      expect(navigateMock).toHaveBeenCalledWith({
        to: '/app/marketplace/plugins/$pluginId',
        params: { pluginId: 'fixture.remote' }
      })

      const toggle = screen.getByRole('switch', { name: 'Fixture Remote' })
      expect(toggle).toBeChecked()

      await act(async () => {
        fireEvent.click(toggle)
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
        expect(toggle).toBeChecked()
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

    const pendingClear = Promise.withResolvers<{ readonly bootId: string; readonly cacheEpoch: number }>()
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
      if (route === 'plugin.clear_cache') {
        return pendingClear.promise
      }
      return undefined
    })

    try {
      const user = userEvent.setup()
      const { unmount } = render(
        <CherryPluginUiHostProvider registry={registry} getBuiltins={() => []}>
          <PluginSettingsDetail pluginId="fixture.meta" registry={registry} />
        </CherryPluginUiHostProvider>
      )

      expect(await screen.findByText('Clear cache only plugin')).toBeInTheDocument()
      expect(screen.queryByText('Plugin not found.')).not.toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: /(more|更多)/i }))
      const clearItem = screen.getByRole('menuitem', { name: /Clear Cache/i })
      expect(clearItem).not.toHaveAttribute('aria-disabled', 'true')
      await user.click(clearItem)

      expect(ipcApi.request).toHaveBeenCalledWith('plugin.clear_cache', { pluginId: 'fixture.meta' })
      expect(registry.getBarrier('fixture.meta').cacheEpoch).toBe(0)

      // 1. Deliver token-bearing broadcast FIRST while Settings request is still pending -> MUST apply clear.
      act(() => {
        for (const listener of listeners.get('plugin.storage_cleared') ?? []) {
          listener({
            pluginId: 'fixture.meta',
            scope: 'cache',
            bootId: 'boot-settings-e2e',
            cacheEpoch: 1
          })
        }
      })
      expect(registry.getBarrier('fixture.meta').cacheEpoch).toBe(1)
      expect(cacheService.getPersist('plugin.ui_persist_cache')).toEqual({
        'fixture.other': { draft: 'keep' }
      })

      // 2. Write a fresh value between broadcast delivery and Settings IPC resolution.
      setPluginUiPersistCacheValue('fixture.meta', 'postClearKey', 'keep-fresh')
      expect(readPluginUiPersistCacheValue('fixture.meta', 'postClearKey')).toBe('keep-fresh')

      // 3. Resolve Settings IPC with the SAME (bootId, cacheEpoch) -> MUST deduplicate (barrier stays 1, fresh write survives).
      await act(async () => {
        pendingClear.resolve({ bootId: 'boot-settings-e2e', cacheEpoch: 1 })
        await Promise.resolve()
      })
      expect(registry.getBarrier('fixture.meta').cacheEpoch).toBe(1)
      expect(readPluginUiPersistCacheValue('fixture.meta', 'postClearKey')).toBe('keep-fresh')

      unmount()

      render(<PluginSettingsDetail pluginId="fixture.missing" registry={registry} />)
      expect(await screen.findByText('Plugin not found.')).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: /(more|更多)/i }))
      expect(screen.getByRole('menuitem', { name: /Clear Cache/i })).toHaveAttribute('aria-disabled', 'true')
    } finally {
      bridge.dispose()
    }
  })

  function renderSkillAccess(withRuntime = true) {
    const pluginId = 'builtin.files'
    const name = 'office-transform'
    const item = {
      id: pluginId,
      builtin: true,
      installState: 'installed-enabled',
      display: { displayName: 'Files' },
      skills: [name, 'another-skill'].map((id) => ({ id, name: id, relativeDir: id })),
      mcpServers: []
    }
    const registry = new UiPluginRegistry()
    const cache = new Map()
    let disabledSkills = ['another-skill']
    const read = vi.fn(async () => ({ disabledSkills, servers: {} }))
    const patch = vi.fn(() => {
      disabledSkills = [name, 'another-skill']
      return { disabledSkills, servers: {} }
    })
    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.get') return item
      if (route === 'plugin.access.get') return read()
      if (route === 'plugin.access.patch') return patch()
      if (route === 'app.get_info') return { homePath: '', resourcesPath: '' }
      return undefined
    }) as typeof ipcApi.request)
    function Runtime() {
      useWindowRuntime()
      return null
    }
    window.root = document.createElement('div')
    const page = (visible: boolean) => (
      <SWRConfig value={{ provider: () => cache }}>
        {withRuntime && <Runtime />}
        {visible && <PluginSettingsDetail pluginId={pluginId} registry={registry} />}
      </SWRConfig>
    )
    const { rerender } = render(page(true))
    return {
      toggle: () => screen.getByRole('switch', { name }),
      show: (visible: boolean) => rerender(page(visible)),
      change: async (enabled: boolean) => {
        disabledSkills = enabled ? ['another-skill'] : [name, 'another-skill']
        await act(async () => emitIpcEvent('plugin.access_changed', { pluginId }))
      },
      read,
      patch
    }
  }

  it.each([true, false])(
    'shows saved skill enabled=%s on immediate return before any remount read resolves',
    async (enabled) => {
      const { toggle, show, change, read } = renderSkillAccess()
      await waitFor(() => expect(toggle()).toBeEnabled())
      if (enabled) {
        fireEvent.click(toggle())
        await waitFor(() => expect(toggle()).not.toBeChecked())
      }
      show(false)
      read.mockClear()
      await act(async () => emitIpcEvent('plugin.access_changed', { pluginId: 'builtin.knowledge' }))
      expect(read).not.toHaveBeenCalled()
      await change(enabled)
      // Hold the mount request so a late refresh cannot hide a stale first render.
      read.mockReturnValue(new Promise(() => {}))
      show(true)
      await waitFor(() => expect(toggle()).toBeEnabled())
      if (enabled) expect(toggle()).toBeChecked()
      else expect(toggle()).not.toBeChecked()
      expect(screen.getByRole('switch', { name: 'another-skill' })).not.toBeChecked()
    }
  )

  it('rechecks access on a quick remount without the window runtime', async () => {
    const { toggle, show, change } = renderSkillAccess(false)
    await waitFor(() => expect(toggle()).toBeEnabled())
    expect(toggle()).toBeChecked()
    show(false)
    await change(false)
    show(true)
    await waitFor(() => expect(toggle()).not.toBeChecked())
  })

  it('keeps the saved skill switch and reports a failed direct change', async () => {
    const error = vi.spyOn(toast, 'error').mockReturnValue('save-failed')
    const { toggle, patch } = renderSkillAccess(false)
    await waitFor(() => expect(toggle()).toBeEnabled())
    patch.mockImplementationOnce(() => {
      throw new Error('write failed')
    })
    fireEvent.click(toggle())
    await waitFor(() => expect(error).toHaveBeenCalledWith({ title: 'Save failed' }))
    expect(toggle()).toBeChecked()
    expect(toggle()).toBeEnabled()
    error.mockRestore()
  })

  it('withholds auto-approval only for tools marked as requiring approval by the host', async () => {
    const id = 'builtin.app'
    const item = {
      id,
      version: '1.0.0',
      builtin: true,
      source: 'builtin',
      installState: 'installed-enabled',
      runtimeState: 'active',
      generation: 1,
      display: { displayName: 'App' },
      skills: [],
      mcpServers: [
        {
          key: 'mcp',
          name: 'app',
          type: 'inMemory',
          sourceFile: id,
          tools: ['redaction_status', 'redaction_update', 'another_sensitive_tool']
        }
      ]
    }
    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.get') return item
      if (route === 'plugin.catalog') return [item]
      if (route === 'plugin.access.get')
        return {
          disabledSkills: [],
          servers: {
            app: {
              enabled: true,
              toolSettings: {
                redaction_update: { autoApprove: true, alwaysAsk: true },
                another_sensitive_tool: { alwaysAsk: true }
              }
            }
          }
        }
      return undefined
    }) as typeof ipcApi.request)
    render(<PluginSettingsDetail pluginId={id} registry={new UiPluginRegistry()} />)
    expect(await screen.findByRole('switch', { name: /enable.*redaction_update/i })).toBeEnabled()
    expect(screen.queryByRole('switch', { name: /auto approve.*redaction_update/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: /auto approve.*another_sensitive_tool/i })).not.toBeInTheDocument()
    expect(screen.getAllByText('Approval required')).toHaveLength(2)
    expect(screen.getByRole('switch', { name: /auto approve.*redaction_status/i })).toBeEnabled()
  })

  it('retains individual tool choices through server toggles and allows opting into auto-approval', async () => {
    const settings = {
      enabled: true,
      toolSettings: { kb_manage: { autoApprove: false } } as Record<
        string,
        { enabled?: boolean; autoApprove?: boolean }
      >
    }
    saveAccess.mockImplementation(async ({ body }: { body: ComponentChange }) => {
      if (body.kind === 'server') settings.enabled = body.enabled
      if (body.kind === 'tool')
        settings.toolSettings[body.name] = {
          ...settings.toolSettings[body.name],
          [body.field]: body.value ?? (body.field !== 'autoApprove' || body.name !== 'kb_manage')
        }
      return { disabledSkills: [], servers: { knowledge: { ...settings } } }
    })
    const id = 'builtin.knowledge'
    const item = {
      id,
      version: '1.0.0',
      builtin: true,
      source: 'builtin',
      installState: 'installed-enabled',
      runtimeState: 'active',
      generation: 1,
      display: { displayName: 'Knowledge' },
      skills: [{ id: 'cherry-knowledge-base', name: 'cherry-knowledge-base', relativeDir: 'cherry-knowledge-base' }],
      mcpServers: [
        {
          key: 'mcp',
          name: 'knowledge',
          type: 'inMemory',
          sourceFile: id,
          tools: ['kb_list', 'kb_manage']
        }
      ]
    }
    vi.mocked(ipcApi.request).mockImplementation((async (route: string, input?: unknown) => {
      if (route === 'plugin.get') return item
      if (route === 'plugin.catalog') return [item]
      if (route === 'plugin.access.get') {
        return {
          disabledSkills: [],
          servers: { knowledge: { enabled: settings.enabled, toolSettings: { ...settings.toolSettings } } }
        }
      }
      if (route === 'plugin.access.patch') {
        return saveAccess({ body: (input as { change: ComponentChange }).change })
      }
      return undefined
    }) as typeof ipcApi.request)
    render(<PluginSettingsDetail pluginId={id} registry={new UiPluginRegistry()} />)
    const user = userEvent.setup()
    const server = await screen.findByRole('switch', { name: 'Knowledge · knowledge' })
    expect(screen.getByText('Browse knowledge bases')).toBeVisible()
    const tool = () => screen.getByRole('switch', { name: /enable.*kb_list/i })
    const approval = () => screen.getByRole('switch', { name: /auto approve.*kb_manage/i })
    expect(approval()).not.toBeChecked()
    await user.click(approval())
    await waitFor(() => expect(approval()).toBeChecked())
    await user.click(tool())
    await waitFor(() => expect(tool()).not.toBeChecked())
    await user.click(screen.getByRole('button', { name: /reset to default.*auto approve.*kb_manage/i }))
    await waitFor(() => expect(approval()).not.toBeChecked())
    expect(tool()).not.toBeChecked()
    await user.click(server)
    await waitFor(() => expect(server).not.toBeChecked())
    expect(tool()).toBeDisabled()
    await user.click(server)
    await waitFor(() => expect(tool()).toBeEnabled())
    expect(tool()).not.toBeChecked()
    await user.click(tool())
    await waitFor(() => expect(tool()).toBeChecked())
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
        return settingsReads === 1
          ? { generation: 0, values: { customPath: '/old/path' } }
          : { generation: 1, values: {} }
      }
      if (route === 'plugin.clear_data') return undefined
      return undefined
    }) as typeof ipcApi.request)

    cacheService.setPersist('plugin.ui_persist_cache', {
      'fixture.detail': { filter: 'open' },
      'fixture.other': { filter: 'closed' }
    })

    const user = userEvent.setup()
    render(<PluginSettingsDetail pluginId="fixture.detail" registry={registry} />)

    const input = await screen.findByDisplayValue('/old/path')
    expect(input).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /(more|更多)/i }))
    await user.click(screen.getByRole('menuitem', { name: /(clear data|清除数据)/i }))
    expect(ipcApi.request).not.toHaveBeenCalledWith('plugin.clear_data', expect.anything())

    fireEvent.click(screen.getByRole('button', { name: /(clear data|清除数据)/i }))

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
        return settingsReads === 1
          ? { generation: 0, values: { customPath: '/stale/path' } }
          : { generation: 1, values: {} }
      }
      if (route === 'plugin.clear_data') {
        emitIpcEvent('plugin.storage_cleared', { pluginId: 'fixture.partial', scope: 'data', generation: 1 })
        throw new Error('directory cleanup failed')
      }
      return undefined
    }) as typeof ipcApi.request)

    cacheService.setPersist('plugin.ui_persist_cache', {
      'fixture.partial': { filter: 'open' },
      'fixture.other': { filter: 'closed' }
    })

    const user = userEvent.setup()
    render(<PluginSettingsDetail pluginId="fixture.partial" registry={registry} />)

    expect(await screen.findByDisplayValue('/stale/path')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /(more|更多)/i }))
    await user.click(screen.getByRole('menuitem', { name: /(clear data|清除数据)/i }))
    fireEvent.click(screen.getByRole('button', { name: /(clear data|清除数据)/i }))

    await waitFor(() => {
      expect(screen.getByRole('textbox')).toHaveValue('')
    })
    expect(cacheService.getPersist('plugin.ui_persist_cache')).toEqual({
      'fixture.other': { filter: 'closed' }
    })
  })

  it('waits for the current Activity refresh before saving edits after a missed clear', async () => {
    const pluginId = 'builtin.vcs'
    const key = 'git.injectAgentContext'
    const registry = new UiPluginRegistry()
    registry.registerPlugin(
      defineUiPlugin({
        id: pluginId,
        settings: {
          titleKey: 'VCS',
          schema: [{ key, type: 'boolean', labelKey: 'Inject context', defaultValue: true }]
        },
        setup() {}
      }),
      { enabled: true }
    )
    type Snapshot = { generation: number; values: Record<string, unknown> }
    const refresh = Promise.withResolvers<Snapshot>()
    const stale = Promise.withResolvers<Snapshot>()
    const resumed = Promise.withResolvers<Snapshot>()
    const save = Promise.withResolvers<void>()
    const reads = [{ generation: 0, values: {} }, refresh.promise, stale.promise, resumed.promise]
    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.catalog') return []
      if (route === 'plugin.settings.get') return reads.shift()
      if (route === 'plugin.settings.set') return save.promise
      return undefined
    }) as typeof ipcApi.request)
    const tab = (visible: boolean) => (
      <Activity mode={visible ? 'visible' : 'hidden'}>
        <PluginSettingsDetail pluginId={pluginId} registry={registry} />
      </Activity>
    )
    const view = render(tab(true))
    const toggle = await screen.findByRole('switch', { name: '' })
    expect(toggle).toBeChecked()
    view.rerender(tab(false))
    act(() => emitIpcEvent('plugin.storage_cleared', { pluginId, scope: 'data', generation: 1 }))
    view.rerender(tab(true))
    expect(screen.getByRole('switch', { name: '' })).toBe(toggle)
    expect(toggle).toBeDisabled()
    await userEvent.click(toggle)
    expect(ipcApi.request).not.toHaveBeenCalledWith('plugin.settings.set', expect.anything())

    await act(async () => refresh.resolve({ generation: 1, values: {} }))
    expect(toggle).toBeEnabled()
    await userEvent.click(toggle)
    expect(ipcApi.request).toHaveBeenCalledWith('plugin.settings.set', { pluginId, key, value: false, generation: 1 })

    view.rerender(tab(false))
    view.rerender(tab(true))
    view.rerender(tab(false))
    view.rerender(tab(true))
    await act(async () => stale.resolve({ generation: 1, values: {} }))
    expect(toggle).toBeDisabled()
    await act(async () => resumed.resolve({ generation: 1, values: {} }))
    expect(toggle).toBeEnabled()
    expect(toggle).not.toBeChecked()
    await act(async () => save.resolve())
  })

  it.each(['absent key', 'saved value'])('drops a focused pre-clear draft for %s', async (initialState) => {
    const pluginId = 'fixture.draft'
    const registry = new UiPluginRegistry()
    registry.registerPlugin(
      defineUiPlugin({
        id: pluginId,
        settings: {
          titleKey: 'Fixture Draft',
          schema: [{ key: 'mode', type: 'string', labelKey: 'Mode', defaultValue: 'default' }]
        },
        setup() {}
      }),
      { enabled: true }
    )
    const initialValues = initialState === 'saved value' ? { mode: 'saved' } : {}
    const cleared = Promise.withResolvers<{ generation: number; values: Record<string, unknown> }>()
    let settingsReads = 0
    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.catalog') return []
      if (route === 'plugin.settings.get') {
        return settingsReads++ === 0 ? { generation: 0, values: initialValues } : cleared.promise
      }
      return undefined
    }) as typeof ipcApi.request)

    render(<PluginSettingsDetail pluginId={pluginId} registry={registry} />)
    const input = await screen.findByDisplayValue(initialValues.mode ?? 'default')

    vi.useFakeTimers()
    try {
      act(() => input.focus())
      fireEvent.change(input, { target: { value: 'discard me' } })
      act(() => {
        vi.advanceTimersByTime(249)
      })
      act(() => emitIpcEvent('plugin.storage_cleared', { pluginId, scope: 'data', generation: 1 }))

      expect(screen.getByRole('textbox')).toHaveValue('default')
      act(() => {
        vi.advanceTimersByTime(250)
      })
      fireEvent.blur(screen.getByRole('textbox'))
      expect(ipcApi.request).not.toHaveBeenCalledWith('plugin.settings.set', expect.anything())

      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'keep me' } })
      act(() => {
        vi.advanceTimersByTime(250)
      })
      expect(screen.getByRole('textbox')).toHaveValue('keep me')
      act(() => {
        emitIpcEvent('plugin.storage_cleared', { pluginId: 'fixture.other', scope: 'data', generation: 2 })
        emitIpcEvent('plugin.storage_cleared', { pluginId, scope: 'cache', cacheEpoch: 1 })
        emitIpcEvent('plugin.storage_cleared', { pluginId, scope: 'data', generation: 1 })
      })
      expect(screen.getByRole('textbox')).toHaveValue('keep me')
      expect(ipcApi.request).toHaveBeenCalledWith('plugin.settings.set', {
        pluginId,
        key: 'mode',
        value: 'keep me',
        generation: 1
      })
      await act(async () => cleared.resolve({ generation: 1, values: {} }))
      expect(screen.getByRole('textbox')).toHaveValue('keep me')

      fireEvent.change(input, { target: { value: 'pending after clear' } })
      act(() => emitIpcEvent('plugin.storage_cleared', { pluginId, scope: 'data', generation: 1 }))
      expect(input).toHaveValue('pending after clear')
      act(() => {
        vi.advanceTimersByTime(250)
      })
      expect(ipcApi.request).toHaveBeenCalledWith('plugin.settings.set', {
        pluginId,
        key: 'mode',
        value: 'pending after clear',
        generation: 1
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not save an untouched string with a null default after a settings refresh', async () => {
    const pluginId = 'fixture.null-default'
    const registry = new UiPluginRegistry()
    registry.registerPlugin(
      defineUiPlugin({
        id: pluginId,
        settings: {
          titleKey: 'Fixture Null Default',
          schema: [{ key: 'mode', type: 'string', labelKey: 'Mode', defaultValue: null }]
        },
        setup() {}
      }),
      { enabled: true }
    )
    let settingsReads = 0
    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.catalog') return []
      if (route === 'plugin.settings.get') {
        return settingsReads++ === 0 ? { generation: 0, values: { mode: 'saved' } } : { generation: 1, values: {} }
      }
      return undefined
    }) as typeof ipcApi.request)

    render(<PluginSettingsDetail pluginId={pluginId} registry={registry} />)
    const input = await screen.findByDisplayValue('saved')
    act(() => input.focus())
    await act(async () => emitIpcEvent('plugin.storage_cleared', { pluginId, scope: 'data', generation: 1 }))

    fireEvent.blur(input)
    expect(input).toHaveValue('')
    expect(ipcApi.request).not.toHaveBeenCalledWith('plugin.settings.set', expect.anything())
  })

  it('ignores obsolete snapshots and save failures during a confirming window reload', async () => {
    const pluginId = 'fixture.confirming'
    const registry = new UiPluginRegistry()
    registry.registerPlugin(
      defineUiPlugin({
        id: pluginId,
        settings: {
          titleKey: 'Fixture Confirming',
          schema: [{ key: 'mode', type: 'string', labelKey: 'Mode', defaultValue: 'default' }]
        },
        setup() {}
      }),
      { enabled: true }
    )
    const oldSave = Promise.withResolvers<void>()
    const oldRead = Promise.withResolvers<{ generation: number; values: Record<string, unknown> }>()
    const confirmingRead = Promise.withResolvers<{ generation: number; values: Record<string, unknown> }>()
    let settingsReads = 0
    vi.mocked(ipcApi.request).mockImplementation((async (route: string, input?: { generation?: number }) => {
      if (route === 'plugin.catalog') return []
      if (route === 'plugin.settings.get') {
        return [
          { generation: 0, values: { mode: 'saved' } },
          oldRead.promise,
          { generation: 2, values: {} },
          confirmingRead.promise
        ][settingsReads++]
      }
      if (route === 'plugin.settings.set' && input?.generation === 0) return oldSave.promise
      if (route === 'plugin.clear_data')
        emitIpcEvent('plugin.storage_cleared', { pluginId, scope: 'data', generation: 2 })
      return undefined
    }) as typeof ipcApi.request)

    render(<PluginSettingsDetail pluginId={pluginId} registry={registry} />)
    const input = await screen.findByDisplayValue('saved')
    fireEvent.change(input, { target: { value: 'same edit' } })
    fireEvent.blur(input)
    expect(input).toHaveValue('same edit')

    act(() => emitIpcEvent('plugin.storage_cleared', { pluginId, scope: 'data', generation: 1 }))
    expect(input).toHaveValue('default')
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /(more|更多)/i }))
    await user.click(screen.getByRole('menuitem', { name: /(clear data|清除数据)/i }))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /(clear data|清除数据)/i })))
    expect(input).toHaveValue('default')

    fireEvent.change(input, { target: { value: 'same edit' } })
    fireEvent.blur(input)
    expect(input).toHaveValue('same edit')
    await act(async () => {
      oldSave.reject(new Error('old save failed'))
      oldRead.resolve({ generation: 1, values: { mode: 'obsolete snapshot' } })
    })
    expect(input).toHaveValue('same edit')

    await act(async () => confirmingRead.resolve({ generation: 2, values: {} }))
    expect(input).toHaveValue('same edit')
    expect(ipcApi.request).toHaveBeenCalledWith('plugin.settings.set', {
      pluginId,
      key: 'mode',
      value: 'same edit',
      generation: 2
    })
  })

  it('keeps the newer save after an older failure and applies a subsequent same-generation refresh', async () => {
    const pluginId = 'fixture.refresh-after-save'
    const registry = new UiPluginRegistry()
    registry.registerPlugin(
      defineUiPlugin({
        id: pluginId,
        settings: {
          titleKey: 'Fixture Refresh After Save',
          schema: [{ key: 'mode', type: 'string', labelKey: 'Mode', defaultValue: 'default' }]
        },
        setup() {}
      }),
      { enabled: true }
    )
    const olderSave = Promise.withResolvers<void>()
    let storedMode = 'initial value'
    vi.mocked(ipcApi.request).mockImplementation((async (route: string, input?: { value?: string }) => {
      if (route === 'plugin.catalog') return []
      if (route === 'plugin.settings.get') return { generation: 0, values: { mode: storedMode } }
      if (route === 'plugin.settings.set' && input?.value === 'older edit') return olderSave.promise
      if (route === 'plugin.clear_data') throw new Error('clear failed before purge')
      return undefined
    }) as typeof ipcApi.request)

    render(<PluginSettingsDetail pluginId={pluginId} registry={registry} />)
    const input = await screen.findByDisplayValue('initial value')
    fireEvent.change(input, { target: { value: 'older edit' } })
    fireEvent.blur(input)
    expect(ipcApi.request).toHaveBeenCalledWith('plugin.settings.set', {
      pluginId,
      key: 'mode',
      value: 'older edit',
      generation: 0
    })

    fireEvent.change(input, { target: { value: 'newer edit' } })
    await act(async () => fireEvent.blur(input))
    expect(ipcApi.request).toHaveBeenCalledWith('plugin.settings.set', {
      pluginId,
      key: 'mode',
      value: 'newer edit',
      generation: 0
    })
    await act(async () => olderSave.reject(new Error('older save failed')))
    expect(input).toHaveValue('newer edit')

    storedMode = 'refreshed value'
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /(more|更多)/i }))
    await user.click(screen.getByRole('menuitem', { name: /(clear data|清除数据)/i }))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /(clear data|清除数据)/i })))
    expect(input).toHaveValue('refreshed value')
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
        return { generation: 0, values: { maxRetries: 10 } }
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
        value: 0,
        generation: 0
      })
    })
  })

  function mockInstalledPlugin(skillsCount: number) {
    const plugin = {
      id: 'atlas',
      version: '1.0.0',
      builtin: false,
      installState: 'installed-enabled',
      runtimeState: 'active',
      generation: 1,
      source: 'local',
      display: { displayName: 'Atlas' },
      skills: Array.from({ length: skillsCount }, (_, i) => ({
        id: `tool-${i}`,
        name: `Tool ${i}`,
        relativeDir: `skills/tool-${i}`
      })),
      mcpServers: [],
      diagnostics: []
    }
    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.catalog') return [plugin]
      if (route === 'plugin.get') return plugin
      if (route === 'plugin.settings.get') return { generation: 0, values: {} }
      return undefined
    }) as typeof ipcApi.request)

    return plugin
  }

  it.each([
    [0, null],
    [1, '1 competenza'],
    [2, '2 competenze']
  ])('renders the Italian plugin list with skill count %i and badge %s', async (count, badge) => {
    await i18n.changeLanguage('it-IT')
    mockInstalledPlugin(count)
    renderWithSWR(<PluginsSettings registry={new UiPluginRegistry()} />)

    expect(await screen.findByText('Atlas')).toBeVisible()
    expect(screen.queryByText('1 competenze')).not.toBeInTheDocument()
    if (badge) {
      expect(screen.getByText(badge)).toBeVisible()
    } else {
      expect(screen.queryByText(/competen/i)).not.toBeInTheDocument()
    }
    expect(screen.queryByText(/skill/i)).not.toBeInTheDocument()
  })

  it.each([
    ['it-it', '10 competenze', 'Competenze (10)', 'Atlas insieme alle competenze incluse'],
    ['en-us', '10 Skills', 'Skills (10)', 'Atlas along with its bundled skills']
  ])('uses consistent installed plugin skill terminology in %s', async (locale, badge, heading, description) => {
    await i18n.changeLanguage(locale)
    const registry = new UiPluginRegistry()
    const plugin = mockInstalledPlugin(10)
    const user = userEvent.setup()
    const list = renderWithSWR(<PluginsSettings registry={registry} />)
    expect(await screen.findByText(badge)).toBeVisible()
    list.unmount()

    renderWithSWR(<PluginSettingsDetail pluginId={plugin.id} registry={registry} />)
    expect(await screen.findByText(heading)).toBeVisible()
    await user.click(screen.getByRole('button', { name: i18n.t('common.more') }))
    await user.click(screen.getByRole('menuitem', { name: i18n.t('settings.plugins.uninstall') }))
    expect(await screen.findByText(description, { exact: false })).toBeVisible()
  })

  it('lets the enable toggle wrap below the skill count badge in a narrow plugin row', async () => {
    await i18n.changeLanguage('it-it')
    const registry = new UiPluginRegistry()
    const plugin = {
      id: 'qa',
      version: '0.0.0',
      builtin: false,
      installState: 'installed-enabled',
      runtimeState: 'active',
      generation: 1,
      source: 'local',
      display: { displayName: 'QA' },
      skills: [
        { id: 'one', name: 'One', relativeDir: 'skills/one' },
        { id: 'two', name: 'Two', relativeDir: 'skills/two' }
      ],
      mcpServers: [],
      diagnostics: []
    }
    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.catalog') return [plugin]
      if (route === 'plugin.get') return plugin
      if (route === 'plugin.settings.get') return { generation: 0, values: {} }
      return undefined
    }) as typeof ipcApi.request)

    renderWithSWR(<PluginsSettings registry={registry} />)
    await screen.findByText('2 competenze')
    const controls = screen.getByRole('switch', { name: 'QA' }).parentElement
    const row = controls?.parentElement

    // At the minimum window size with 200% zoom the row is ~174 CSS px wide and the badge cannot shrink,
    // so the controls must be able to wrap instead of squeezing the badge into the toggle.
    expect(row).not.toHaveClass('flex-nowrap')
    expect(row).toHaveClass('flex-wrap')
    expect(row?.firstElementChild?.className).toMatch(/\bbasis-/)
    expect(controls).toHaveClass('ml-auto')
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
      if (route === 'plugin.settings.get') return { generation: 0, values: {} }
      return undefined
    }) as typeof ipcApi.request)

    const { unmount } = renderWithSWR(
      <ExtensionsProvider>
        <PluginsSettings registry={registry} />
      </ExtensionsProvider>
    )

    const menu = userEvent.setup()
    await menu.click(screen.getByRole('button', { name: i18n.t('extensions.add_menu.custom') }))
    await menu.click(await screen.findByTestId('extensions-add-package'))
    const urlInput = await screen.findByRole('textbox', { name: /^(URL|链接)$/i })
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
    let attempts = 0
    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.get') return attempts ? null : installedItem
      if (route === 'plugin.settings.get') return { generation: 0, values: {} }
      if (route === 'plugin.uninstall' && ++attempts === 1) {
        emitIpcEvent('plugin.state_changed', {
          id: 'cloudflare',
          version: '1.0.4',
          builtin: false,
          installState: 'uninstalled',
          runtimeState: 'disposed',
          generation: 0
        } satisfies PluginDescriptorSummary)
        throw new Error('cleanup denied')
      }
      return undefined
    }) as typeof ipcApi.request)

    const user = userEvent.setup()
    render(<PluginSettingsDetail pluginId="cloudflare" registry={registry} />)

    expect(await screen.findByText('Developer Tools')).toBeInTheDocument()
    expect(screen.getAllByText('Cloudflare, Inc.').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('Skills (1)')).toBeInTheDocument()
    expect(screen.getByText('MCP Servers (1)')).toBeInTheDocument()
    expect(screen.getByText('Information')).toBeInTheDocument()
    expect(screen.getByText('wrangler')).toBeInTheDocument()
    expect(screen.getByText('https://docs.mcp.cloudflare.com/mcp')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /(more|更多)/i }))
    await user.click(screen.getByRole('menuitem', { name: /(uninstall|卸载)/i }))
    fireEvent.click(screen.getByRole('button', { name: /(uninstall|卸载)/i }))

    await waitFor(() => {
      expect(ipcApi.request).toHaveBeenCalledWith('plugin.uninstall', { pluginId: 'cloudflare' })
    })
    expect(navigateMock).not.toHaveBeenCalled()
    const retry = await screen.findByRole('button', { name: /(retry|重试)/i })
    await waitFor(() => expect(retry).toBeEnabled())
    await user.click(retry)
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith({ to: '/app/marketplace/plugins' }))
    expect(attempts).toBe(2)
    expect(ipcApi.request).toHaveBeenCalledWith('plugin.uninstall', { pluginId: 'cloudflare', cleanupOnly: true })
  })

  it('localizes built-in names and matches both the translated and original names', async () => {
    await i18n.changeLanguage('zh-cn')
    const item = {
      id: 'builtin.files',
      builtin: true,
      installState: 'installed-enabled',
      display: { displayName: 'Files & Documents' },
      skills: [],
      mcpServers: []
    }
    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.catalog') return [item]
      if (route === 'plugin.get') return item
      return undefined
    }) as typeof ipcApi.request)
    const registry = new UiPluginRegistry()
    const list = renderWithSWR(<PluginsSettings registry={registry} />)
    const row = { name: '文件与文档' }
    await screen.findByRole('button', row)
    const input = await screen.findByRole('textbox')
    for (const value of ['文档', 'Documents']) {
      fireEvent.change(input, { target: { value: 'xxx' } })
      await waitFor(() => expect(screen.queryByRole('button', row)).toBeNull())
      fireEvent.change(input, { target: { value } })
      await screen.findByRole('button', row)
    }
    list.unmount()
    renderWithSWR(<PluginSettingsDetail pluginId={item.id} registry={registry} />)
    expect(await screen.findByRole('heading', row)).toBeVisible()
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

    renderWithSWR(<PluginsSettings registry={registry} />)

    const alphaRow = await screen.findByRole('button', { name: /^Alpha Toolkit/ })
    expect(screen.getByRole('button', { name: /^Beta Utilities/ })).toBeInTheDocument()
    fireEvent.click(alphaRow)
    expect(navigateMock).toHaveBeenCalledWith({
      to: '/app/marketplace/plugins/$pluginId',
      params: { pluginId: 'alpha-tools' }
    })

    const searchInput = await screen.findByRole('textbox')
    fireEvent.change(searchInput, { target: { value: 'Beta' } })

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /^Alpha Toolkit/ })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: /^Beta Utilities/ })).toBeInTheDocument()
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
      if (route === 'plugin.get') return itemWithIds
      if (route === 'plugin.settings.get') return { generation: 0, values: {} }
      return undefined
    }) as typeof ipcApi.request)

    render(<PluginSettingsDetail pluginId="acme-tools" registry={registry} />)

    const skillRow = (await screen.findByText('acme-lint')).closest('[role="button"]')!
    expect(skillRow).toBeTruthy()
    fireEvent.click(skillRow)
    expect(navigateMock).toHaveBeenCalledWith({
      to: '/app/marketplace/skills/$skillId',
      params: { skillId: 'skill-row-1' }
    })

    const mcpRow = screen.getByText('Acme Runner').closest('[role="button"]')!
    expect(mcpRow).toBeTruthy()
    fireEvent.click(mcpRow)
    expect(navigateMock).toHaveBeenCalledWith({
      to: '/app/marketplace/mcp/$serverId',
      params: { serverId: 'mcp-row-1' }
    })
  })

  it('filters out standalone single-skill wrappers, hides synthetic v0.0.0, and supports search without component tabs', async () => {
    const registry = new UiPluginRegistry()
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
            id: 'cherryin-solo-1a2b3c4d',
            version: '0.0.0',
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

    renderWithSWR(<PluginsSettings registry={registry} />)

    await screen.findByRole('button', { name: 'Builtin Plugin' })
    expect(screen.queryByRole('tab')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Standalone Skill' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Full Bundle' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Skill Pack' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'DXT Server' })).toBeInTheDocument()
    expect(screen.queryByText('v0.0.0')).not.toBeInTheDocument()
    expect(screen.getByText('v1.2.0')).toBeInTheDocument()

    // Search yielding empty filtered state
    const searchInput = await screen.findByRole('textbox')
    fireEvent.change(searchInput, { target: { value: 'nonexistent-keyword' } })
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'DXT Server' })).not.toBeInTheDocument()
      expect(screen.getByText(/no results|没有结果|未找到/i)).toBeInTheDocument()
    })
  })

  it('shows a long plugin description and every skill without requiring expansion', async () => {
    const description = `Documentation: https://example.org/${'a'.repeat(450)}`
    const plugin = {
      id: 'skill-bundle',
      version: '0.0.0',
      builtin: false,
      installState: 'installed-enabled',
      display: { displayName: 'Skill bundle', longDescription: description },
      skills: Array.from({ length: 8 }, (_, i) => ({
        id: `skill-${i}`,
        name: `Skill ${i}`,
        relativeDir: `skills/${i}`
      })),
      mcpServers: []
    }
    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.get') return plugin
      return undefined
    }) as typeof ipcApi.request)

    render(<PluginSettingsDetail pluginId={plugin.id} registry={new UiPluginRegistry()} />)
    expect(await screen.findByText(description)).toBeVisible()
    for (const skill of plugin.skills) expect(screen.getByText(skill.name)).toBeVisible()
    expect(screen.queryByRole('button', { name: /expand|collapse|show .*more|show less/i })).toBeNull()
    expect(screen.queryByText('v0.0.0')).not.toBeInTheDocument()
  })

  it('patches state_changed in place for loaded plugins without refetching plugin.catalog', async () => {
    const registry = new UiPluginRegistry()
    const item = {
      id: 'loaded-plugin',
      version: '1.0.0',
      builtin: false,
      installState: 'installed-enabled' as const,
      runtimeState: 'active' as const,
      generation: 1,
      source: 'local' as const,
      display: { displayName: 'Loaded Plugin', shortDescription: 'Stays cached' },
      skills: [],
      mcpServers: [],
      diagnostics: []
    }
    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.catalog') return [item]
      if (route === 'plugin.get') return { ...item, installState: 'installed-disabled' }
      return undefined
    }) as typeof ipcApi.request)

    renderWithSWR(<PluginsSettings registry={registry} />)
    expect(await screen.findByText('Loaded Plugin')).toBeInTheDocument()

    const catalogCallsBefore = vi
      .mocked(ipcApi.request)
      .mock.calls.filter(([route]) => route === 'plugin.catalog').length
    expect(catalogCallsBefore).toBe(1)

    act(() => {
      emitIpcEvent('plugin.state_changed', {
        id: 'loaded-plugin',
        version: '1.0.0',
        builtin: false,
        installState: 'installed-disabled',
        runtimeState: 'disposed',
        generation: 2
      } satisfies PluginDescriptorSummary)
    })

    expect(screen.getByRole('switch', { name: 'Loaded Plugin' })).not.toBeChecked()
    const catalogCallsAfter = vi
      .mocked(ipcApi.request)
      .mock.calls.filter(([route]) => route === 'plugin.catalog').length
    expect(catalogCallsAfter).toBe(1)
  })

  it.each([
    ['1.3.0', 'item'],
    ['1.4.0', 'item'],
    ['1.4.0', 'missing'],
    ['1.4.0', 'error']
  ] as const)(
    'refreshes searchable metadata and component counts after a local update to %s with a %s read',
    async (version, readResult) => {
      const user = userEvent.setup()
      const item = {
        id: 'local-weather',
        version: '1.3.0',
        builtin: false,
        installState: 'installed-enabled' as const,
        runtimeState: 'dormant' as const,
        generation: 0,
        source: 'local' as const,
        display: { displayName: 'Weather 0010' },
        skills: [],
        mcpServers: []
      }
      const updated = {
        ...item,
        version,
        display: { displayName: 'Thermometer 0010' },
        mcpServers: [{ key: 'weather', name: 'Weather', type: 'stdio' as const, sourceFile: '.mcp.json' }]
      }
      let latestItem: PluginCatalogItem = item
      vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
        if (route === 'plugin.catalog') return [latestItem]
        if (route === 'plugin.get') {
          if (readResult === 'error') throw new Error('Plugin read failed')
          return readResult === 'missing' ? null : latestItem
        }
        return undefined
      }) as typeof ipcApi.request)

      renderWithSWR(<PluginsSettings registry={new UiPluginRegistry()} />)
      expect(await screen.findByRole('button', { name: 'Weather 0010' })).toBeVisible()
      await user.type(await screen.findByRole('textbox'), 'Thermometer')
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Weather 0010' })).not.toBeInTheDocument())

      latestItem = updated
      act(() => {
        emitIpcEvent('plugin.state_changed', {
          id: item.id,
          version,
          builtin: false,
          installState: 'installed-enabled',
          runtimeState: 'dormant',
          generation: 0
        } satisfies PluginDescriptorSummary)
      })

      expect(await screen.findByRole('button', { name: 'Thermometer 0010' })).toBeVisible()
      const mcpBadge = i18n.t('settings.plugins.mcpCountBadge', { count: 1 })
      expect(screen.getByText(mcpBadge)).toBeVisible()
      latestItem = { ...updated, mcpServers: [] }
      act(() => {
        emitIpcEvent('plugin.state_changed', latestItem)
      })
      await waitFor(() => expect(screen.queryByText(mcpBadge)).not.toBeInTheDocument())
    }
  )

  it.each(['catalog-first', 'update-first'])(
    'preserves other plugins when an update races initial loading in %s order',
    async (order) => {
      const item = {
        id: 'loading-weather',
        version: '1.3.0',
        builtin: false,
        installState: 'installed-enabled' as const,
        runtimeState: 'dormant' as const,
        generation: 0,
        source: 'local' as const,
        display: { displayName: 'Weather 0010' },
        skills: [],
        mcpServers: []
      }
      const other = { ...item, id: 'other-plugin', display: { displayName: 'Other Plugin' } }
      const updated = { ...item, version: '1.4.0', display: { displayName: 'Thermometer 0010' } }
      let resolveCatalog!: (value: PluginCatalogItem[]) => void
      let resolveUpdate!: (value: PluginCatalogItem[]) => void
      const pendingCatalog = new Promise<PluginCatalogItem[]>((resolve) => {
        resolveCatalog = resolve
      })
      const pendingUpdate = new Promise<PluginCatalogItem[]>((resolve) => {
        resolveUpdate = resolve
      })
      let initialRequested = false
      vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
        if (route === 'plugin.catalog') {
          if (initialRequested) return pendingUpdate
          initialRequested = true
          return pendingCatalog
        }
        if (route === 'plugin.get') return pendingUpdate.then((items) => items[0])
        return undefined
      }) as typeof ipcApi.request)
      renderWithSWR(<PluginsSettings registry={new UiPluginRegistry()} />)
      act(() => {
        emitIpcEvent('plugin.state_changed', updated)
      })

      const finishCatalog = async () => {
        resolveCatalog([item, other])
        await pendingCatalog
      }
      const finishUpdate = async () => {
        resolveUpdate([updated, other])
        await pendingUpdate
      }
      await act(order === 'catalog-first' ? finishCatalog : finishUpdate)
      await act(order === 'catalog-first' ? finishUpdate : finishCatalog)

      expect(screen.getByRole('button', { name: updated.display.displayName })).toBeVisible()
      expect(screen.getByRole('button', { name: other.display.displayName })).toBeVisible()
      expect(screen.queryByRole('button', { name: item.display.displayName })).not.toBeInTheDocument()
    }
  )

  it('keeps an uninstalled plugin removed when a preceding catalog read finishes', async () => {
    const item = {
      id: 'removed-weather',
      version: '1.4.0',
      builtin: false,
      installState: 'installed-enabled' as const,
      runtimeState: 'dormant' as const,
      generation: 0,
      source: 'local' as const,
      display: { displayName: 'Thermometer 0010' },
      skills: [],
      mcpServers: []
    }
    let resolveItem!: (value: typeof item) => void
    const pendingItem = new Promise<typeof item>((resolve) => {
      resolveItem = resolve
    })
    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.catalog') return [item]
      if (route === 'plugin.get') return pendingItem
      return undefined
    }) as typeof ipcApi.request)
    renderWithSWR(<PluginsSettings registry={new UiPluginRegistry()} />)
    expect(await screen.findByRole('button', { name: item.display.displayName })).toBeVisible()

    act(() => {
      emitIpcEvent('plugin.state_changed', item)
      emitIpcEvent('plugin.state_changed', { ...item, installState: 'uninstalled' })
    })
    expect(screen.queryByRole('button', { name: item.display.displayName })).not.toBeInTheDocument()
    await act(async () => {
      resolveItem(item)
      await pendingItem
    })
    expect(screen.queryByRole('button', { name: item.display.displayName })).not.toBeInTheDocument()
  })

  it('loads PluginSettingsDetail via plugin.get instead of plugin.catalog', async () => {
    const registry = new UiPluginRegistry()
    const item = {
      id: 'detail-only',
      version: '1.0.0',
      builtin: false,
      installState: 'installed-enabled' as const,
      runtimeState: 'active' as const,
      generation: 1,
      source: 'local' as const,
      display: { displayName: 'Detail Only Plugin' },
      skills: [],
      mcpServers: [],
      diagnostics: []
    }
    vi.mocked(ipcApi.request).mockImplementation((async (route: string, input?: unknown) => {
      if (route === 'plugin.get' && (input as { pluginId?: string })?.pluginId === 'detail-only') return item
      if (route === 'plugin.settings.get') return { generation: 0, values: {} }
      return undefined
    }) as typeof ipcApi.request)

    renderWithSWR(<PluginSettingsDetail pluginId="detail-only" registry={registry} />)
    expect(await screen.findByText('Detail Only Plugin')).toBeInTheDocument()
    expect(ipcApi.request).toHaveBeenCalledWith('plugin.get', { pluginId: 'detail-only' })
    expect(ipcApi.request).not.toHaveBeenCalledWith('plugin.catalog')
  })

  it('seeds PluginSettingsDetail immediately from shared SWR catalog cache before plugin.get resolves', async () => {
    const registry = new UiPluginRegistry()
    const item = {
      id: 'cached-plugin',
      version: '1.0.0',
      builtin: false,
      installState: 'installed-enabled' as const,
      runtimeState: 'active' as const,
      generation: 1,
      source: 'local' as const,
      display: { displayName: 'Cached Plugin', shortDescription: 'From SWR cache' },
      skills: [],
      mcpServers: [],
      diagnostics: []
    }
    let resolveDetail!: (value: typeof item) => void
    const pendingDetail = new Promise<typeof item>((resolve) => {
      resolveDetail = resolve
    })

    vi.mocked(ipcApi.request).mockImplementation((async (route: string) => {
      if (route === 'plugin.catalog') return [item]
      if (route === 'plugin.get') return pendingDetail
      if (route === 'plugin.settings.get') return { generation: 0, values: {} }
      return undefined
    }) as typeof ipcApi.request)

    const sharedCache = new Map<string, unknown>()
    const listView = renderWithSWR(<PluginsSettings registry={registry} />, sharedCache)
    expect(await screen.findByText('Cached Plugin')).toBeInTheDocument()
    listView.unmount()

    renderWithSWR(<PluginSettingsDetail pluginId="cached-plugin" registry={registry} />, sharedCache)
    expect(screen.getByText('Cached Plugin')).toBeInTheDocument()
    expect(screen.getByText('From SWR cache')).toBeInTheDocument()

    await act(async () => {
      resolveDetail(item)
    })
  })

  it('renders plugin svgIcon from UiPluginRegistry when logoDataUrl is absent and gives logoDataUrl precedence', async () => {
    const registry = new UiPluginRegistry()
    const bridge = attachPluginI18nBridge(registry, i18n)
    const svgA = '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>'
    const svgB = '<svg viewBox="0 0 16 16"><rect width="12" height="12"/></svg>'
    const dataUrl = 'data:image/png;base64,iVBORw0KGgo='

    try {
      registry.registerPlugin(
        defineUiPlugin({
          id: 'fixture.builtin-icon',
          svgIcon: svgA,
          i18n: { resources: { 'en-US': { 'plugin.title': 'Builtin Icon Plugin' } } },
          settings: { titleKey: 'plugin.title' },
          setup() {}
        }),
        { enabled: false }
      )
      registry.registerPlugin(
        defineUiPlugin({
          id: 'fixture.package-logo',
          svgIcon: svgB,
          setup() {}
        })
      )

      const items = [
        {
          id: 'fixture.builtin-icon',
          version: '0.0.1',
          builtin: true,
          installState: 'installed-disabled' as const,
          runtimeState: 'dormant' as const,
          generation: 1,
          source: 'builtin' as const,
          display: { displayName: 'Builtin Icon Plugin' },
          skills: [],
          mcpServers: [],
          diagnostics: []
        },
        {
          id: 'fixture.package-logo',
          version: '1.0.0',
          builtin: false,
          installState: 'installed-enabled' as const,
          runtimeState: 'active' as const,
          generation: 1,
          source: 'local' as const,
          display: { displayName: 'Package Logo Plugin', logoDataUrl: dataUrl },
          skills: [],
          mcpServers: [],
          diagnostics: []
        }
      ]

      vi.mocked(ipcApi.request).mockImplementation((async (route: string, input?: unknown) => {
        if (route === 'plugin.catalog') return items
        if (route === 'plugin.get') {
          const id = (input as { pluginId?: string })?.pluginId
          return items.find((item) => item.id === id) ?? null
        }
        if (route === 'plugin.settings.get') return { generation: 0, values: {} }
        return undefined
      }) as typeof ipcApi.request)

      const listView = renderWithSWR(<PluginsSettings registry={registry} />)
      expect(await screen.findByText('Builtin Icon Plugin')).toBeInTheDocument()
      const imgs = listView.container.querySelectorAll('img')
      expect(Array.from(imgs).map((img) => img.getAttribute('src'))).toContain(
        `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgA)}`
      )
      expect(Array.from(imgs).map((img) => img.getAttribute('src'))).toContain(dataUrl)
      listView.unmount()

      const detailView = renderWithSWR(<PluginSettingsDetail pluginId="fixture.builtin-icon" registry={registry} />)
      expect(await screen.findByText('Builtin Icon Plugin')).toBeInTheDocument()
      expect(detailView.container.querySelector('img')).toBeNull()
    } finally {
      bridge.dispose()
    }
  })
})

describe('MCP servers in the installed list', () => {
  const plugin = {
    id: 'acme-tools',
    version: '1.0.0',
    builtin: false,
    installState: 'installed-enabled',
    display: { displayName: 'Acme Tools' },
    skills: [],
    mcpServers: []
  }
  const server = (over: Partial<McpServer>): McpServer => ({
    id: 'user-mcp',
    name: 'My MCP',
    type: 'stdio',
    command: 'node',
    isActive: true,
    ...over
  })
  const names = () => screen.queryAllByTestId('mcp-server-row').map((row) => row.textContent?.trim())
  const chooseFilter = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
    await user.click(screen.getByRole('button', { name: 'Filter' }))
    await user.click(await screen.findByRole('menuitemradio', { name }))
  }

  beforeEach(async () => {
    await i18n.changeLanguage('en-us')
    vi.mocked(ipcApi.request).mockImplementation((async (route: string) =>
      route === 'plugin.catalog' ? [plugin] : undefined) as typeof ipcApi.request)
    mcpServers.current = [
      server({}),
      server({ id: 'fetch', name: '@cherry/fetch', type: 'inMemory', installSource: 'builtin', isActive: false }),
      server({ id: 'bundled', name: 'Bundled MCP', sourcePluginId: plugin.id })
    ]
  })
  afterEach(() => {
    mcpServers.current = []
  })

  it('lists servers next to plugins and shows a plugin’s own servers only when asked for MCP', async () => {
    const user = userEvent.setup()
    renderWithSWR(<PluginsSettings registry={new UiPluginRegistry()} />)
    expect(await screen.findByRole('switch', { name: 'Acme Tools' })).toBeVisible()
    expect(names()).toEqual(['My MCP', 'Fetch Read web pages'])

    await chooseFilter(user, 'MCP')
    expect(names()).toEqual(['My MCP', 'Fetch Read web pages', 'Bundled MCP'])
    expect(screen.getByRole('heading', { name: /From Plugins/i })).toBeVisible()
    expect(screen.queryByRole('switch', { name: 'Acme Tools' })).toBeNull()

    await chooseFilter(user, 'Disabled')
    expect(names()).toEqual(['Fetch Read web pages'])
  })

  it('opens on MCP servers from the address of the former MCP page', async () => {
    renderWithSWR(<PluginsSettings registry={new UiPluginRegistry()} initialFilter="mcp" />)
    await waitFor(() => expect(names()).toContain('Bundled MCP'))
    expect(screen.queryByRole('switch', { name: 'Acme Tools' })).toBeNull()
  })

  it('exports every user server even when the search hides them, once at a time', async () => {
    const user = userEvent.setup()
    const saving = Promise.withResolvers<string | null>()
    const save = vi.fn((_name: string, _content: Uint8Array) => saving.promise)
    Object.assign(window.api.file, { save })
    mcpServers.current = [
      server({ id: 'builtin', name: '@cherry/filesystem', installSource: 'builtin' }),
      server({ id: 'a', name: 'same' }),
      server({ id: 'b', name: 'same' })
    ]
    renderWithSWR(
      <ExtensionsProvider>
        <PluginsSettings registry={new UiPluginRegistry()} />
      </ExtensionsProvider>
    )
    await user.type(await screen.findByRole('textbox', { name: 'Search plugins' }), 'nothing matches this')
    await waitFor(() => expect(names()).toEqual([]))

    await user.click(screen.getByTestId('extensions-add-menu-trigger'))
    await user.click(await screen.findByTestId('extensions-export-mcp-json'))
    expect(save).toHaveBeenCalledOnce()
    const [fileName, content] = save.mock.calls[0]
    expect(fileName).toBe('mcp-servers.json')
    expect(Object.keys(JSON.parse(new TextDecoder().decode(content)).mcpServers)).toEqual(['same', 'same-2'])

    await user.click(screen.getByTestId('extensions-add-menu-trigger'))
    expect(await screen.findByTestId('extensions-export-mcp-json')).toHaveAttribute('aria-disabled', 'true')
    await act(async () => saving.resolve(null))
    expect(screen.getByTestId('extensions-export-mcp-json')).not.toHaveAttribute('aria-disabled', 'true')
  })

  it('has nothing to export when only built-in servers are installed', async () => {
    const user = userEvent.setup()
    mcpServers.current = [server({ id: 'builtin', name: '@cherry/filesystem', installSource: 'builtin' })]
    renderWithSWR(
      <ExtensionsProvider>
        <PluginsSettings registry={new UiPluginRegistry()} />
      </ExtensionsProvider>
    )
    await user.click(await screen.findByTestId('extensions-add-menu-trigger'))
    expect(await screen.findByTestId('extensions-export-mcp-json')).toHaveAttribute('aria-disabled', 'true')
  })
})
