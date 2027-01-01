// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { SWRConfig } from 'swr'
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest'

import { DataApiErrorFactory, ErrorCode } from '@shared/data/api/errors'
import { BuiltinMcpServerNames } from '@shared/utils/mcp'
import { isPluginManagedSkill, resolveEffectiveSkillSource } from '@shared/utils/pluginClassification'

const mocks = vi.hoisted(() => ({
  fileSelect: vi.fn(),
  navigate: vi.fn(),
  pathname: '/app/marketplace/plugins',
  search: {} as Record<string, string>,
  pluginsCatalog: [] as Array<Record<string, unknown>>,
  skills: [] as Array<Record<string, unknown>>,
  mcpServers: [] as Array<Record<string, unknown>>,
  ipcRequest: vi.fn(),
  addMcpServer: vi.fn(),
  importMcpServers: vi.fn(),
  patch: vi.fn(),
  installSkill: vi.fn(),
  launchSkill: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
  toastError: vi.fn(),
  popupConfirm: vi.fn(),
  fileSave: vi.fn(),
  importSystemSkill: vi.fn(),
  refreshSystemSkills: vi.fn(),
  systemSkillsState: {
    skills: [
      {
        id: 'sys-1',
        name: 'claude-helper',
        description: 'System skill from Claude Code',
        directoryPath: '/Users/demo/.claude/skills/claude-helper',
        status: 'available',
        placements: [{ sourceName: 'Claude Code', directoryPath: '/Users/demo/.claude/skills/claude-helper' }]
      },
      {
        id: 'sys-2',
        name: 'cursor-imported',
        description: 'Already imported skill',
        directoryPath: '/Users/demo/.cursor/skills/cursor-imported',
        status: 'registered',
        placements: [{ sourceName: 'Cursor', directoryPath: '/Users/demo/.cursor/skills/cursor-imported' }]
      }
    ] as Array<Record<string, unknown>>,
    loading: false,
    error: null as string | null,
    importing: new Set<string>()
  }
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())

vi.mock('@tanstack/react-router', () => ({
  Outlet: () => <div data-testid="extensions-outlet">outlet</div>,
  useLocation: () => ({ pathname: mocks.pathname, search: mocks.search }),
  useNavigate: () => mocks.navigate
}))

vi.mock('@data/DataApiService', () => ({ dataApiService: { patch: mocks.patch } }))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.ipcRequest },
  useIpcOn: vi.fn()
}))

vi.mock('@renderer/data/hooks/useDataApi', () => ({
  useQuery: (path: string) =>
    path === '/skills' ? { data: mocks.skills, refetch: vi.fn() } : { data: [], refetch: vi.fn() },
  useDataChange: vi.fn(),
  useInvalidateCache: () => vi.fn().mockResolvedValue(undefined)
}))

vi.mock('@renderer/hooks/useMcpServer', () => ({
  useMcpServers: () => ({
    mcpServers: mocks.mcpServers,
    importMcpServers: mocks.importMcpServers,
    addMcpServer: mocks.addMcpServer
  })
}))

vi.mock('@renderer/hooks/useSkills', () => ({
  useInvalidateSkills: () => vi.fn(),
  useSkillInstall: () => ({ install: mocks.installSkill }),
  useSystemSkills: () => ({
    ...mocks.systemSkillsState,
    importSkill: mocks.importSystemSkill,
    refresh: mocks.refreshSystemSkills
  })
}))

vi.mock('@renderer/hooks/useSkillLauncher', () => ({
  SkillLauncherProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useSkillLauncher: () => mocks.launchSkill
}))

vi.mock('@renderer/services/toast', () => ({
  toast: { success: mocks.toastSuccess, warning: mocks.toastWarning, error: mocks.toastError }
}))

vi.mock('@renderer/services/popup', () => ({
  popup: { confirm: (...args: unknown[]) => mocks.popupConfirm(...args) }
}))

vi.mock('@renderer/components/dependencies/EnvironmentDependencies', () => ({
  default: ({ layout, headerMode }: { layout?: string; headerMode?: string }) => (
    <div data-testid="env-deps-grid" data-layout={layout} data-header-mode={headerMode}>
      deps
    </div>
  )
}))

vi.mock('@renderer/components/resourceCatalog/dialogs/skill', () => ({
  SkillMarketplaceDialog: () => null,
  SystemSkillDialog: () => null
}))

vi.mock('@renderer/components/extensions/AddSubscriptionDialog', () => ({
  AddSubscriptionDialog: () => null
}))

vi.mock('@renderer/components/LazyCodeEditor', () => ({
  LazyCodeEditor: ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
    <textarea data-testid="mock-code-editor" value={value} onChange={(event) => onChange(event.target.value)} />
  )
}))

vi.mock('@renderer/components/icons/FallbackFavicon', () => ({
  default: ({ hostname, alt, fullBleed }: { hostname: string; alt: string; fullBleed?: boolean }) => (
    <img
      data-testid={`favicon-${hostname}`}
      data-full-bleed={String(Boolean(fullBleed))}
      src={`https://favicon.test/${hostname}`}
      alt={alt}
    />
  )
}))

import { AddCustomMcpDialog } from '@renderer/components/extensions/AddCustomMcpDialog'
import { ExtensionsAddMenu } from '@renderer/components/extensions/ExtensionsAddMenu'
import { ExtensionsProvider, useExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import { InstallExtensionDialog } from '@renderer/components/extensions/InstallExtensionDialog'
import { OfficialPluginInstaller } from '@renderer/components/extensions/OfficialPluginInstaller'
import { MarketplacePlugins } from '@renderer/pages/marketplace/MarketplacePlugins'
import { OPEN_MAIN_ROUTE_EVENT } from '@renderer/services/mainWindowNavigation'
import { safeValidateMcpConfig } from '@renderer/types/mcp'

import { ExtensionsLayout } from '../ExtensionsLayout'
import { ExtensionsScanPage } from '../ExtensionsScanPage'
import { ExtensionsSourcesPage } from '../ExtensionsSourcesPage'

beforeEach(async () => {
  await i18next.changeLanguage('en-us')
  vi.clearAllMocks()
  mocks.popupConfirm.mockResolvedValue(true)
  MockUsePreferenceUtils.resetMocks()
  MockUsePreferenceUtils.setPreferenceValue('agent.skills.external_export.enabled', false)
  MockUsePreferenceUtils.setPreferenceValue('ui.marketplace.skill_sources', [])
  mocks.pathname = '/app/marketplace/plugins'
  mocks.search = {}
  mocks.pluginsCatalog = [
    {
      id: 'plug-1',
      version: '1.0.0',
      builtin: false,
      installState: 'installed-enabled',
      runtimeState: 'active',
      generation: 1,
      source: 'local',
      installedAt: 200,
      display: { displayName: 'Recent Plugin', shortDescription: 'desc' },
      skills: [],
      mcpServers: [],
      diagnostics: []
    },
    {
      id: 'builtin-plug',
      version: '1.0.0',
      builtin: true,
      installState: 'installed-enabled',
      runtimeState: 'active',
      generation: 1,
      source: 'builtin',
      installedAt: 500,
      display: { displayName: 'Builtin Plugin', shortDescription: 'builtin' },
      skills: [],
      mcpServers: [],
      diagnostics: []
    }
  ]
  mocks.skills = [
    { id: 'skill-1', name: 'Recent Skill', source: 'local', createdAt: '2026-01-02T00:00:00Z' },
    {
      id: 'skill-creator',
      name: 'skill-creator',
      folderName: 'skill-creator',
      source: 'builtin',
      createdAt: '2026-01-01T00:00:00Z'
    }
  ]
  mocks.ipcRequest.mockImplementation(async (route: string) => {
    if (route === 'plugin.catalog') return mocks.pluginsCatalog
    if (route === 'plugin.discover_local') return []
    if (route === 'mcp.server.discover_local') return []
    if (route === 'binary.get_tool_snapshots') {
      return {
        uv: { availability: { source: 'managed' } },
        bun: { availability: { source: 'none' } }
      }
    }
    return undefined
  })
  mocks.mcpServers = [
    { id: 'mcp-1', name: 'Recent MCP', type: 'stdio', isActive: false, installSource: 'manual', installedAt: 300 },
    {
      id: 'mcp-builtin',
      name: 'Builtin MCP',
      type: 'stdio',
      isActive: false,
      installSource: 'builtin',
      installedAt: 999
    },
    {
      id: 'mcp-browser',
      name: BuiltinMcpServerNames.browser,
      type: 'inMemory',
      isActive: true,
      installSource: 'builtin',
      installedAt: 999
    }
  ]
  mocks.installSkill.mockResolvedValue({ skill: { id: 'skill-1', name: 'weather-skill' } })
  Object.assign(window, {
    api: {
      ...window.api,
      file: { save: mocks.fileSave, select: mocks.fileSelect, getPathForFile: vi.fn() }
    }
  })
})

afterEach(() => {
  cleanup()
})

describe('ExtensionsLayout and ExtensionsSettingsPopover', () => {
  it('switches views for each category and recalls them independently', async () => {
    const user = userEvent.setup()
    mocks.pathname = '/app/marketplace'
    mocks.search = { mcpView: 'sources', mcpProvider: 'bailian' }
    const { rerender } = render(<ExtensionsLayout />)

    const sidebar = within(screen.getByRole('complementary', { name: 'Extensions' }))
    const category = (name: RegExp) => sidebar.getByRole('button', { name })
    expect(category(/^MCP 2$/)).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('radio', { name: 'Get More' })).toBeChecked()

    await user.click(screen.getByRole('radio', { name: 'Installed' }))
    expect(mocks.navigate).toHaveBeenLastCalledWith({ to: '/app/marketplace/mcp' })
    mocks.pathname = '/app/marketplace/mcp'
    mocks.search = {}
    rerender(<ExtensionsLayout />)
    expect(category(/^MCP 2$/)).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('radio', { name: 'Installed' })).toBeChecked()

    await user.click(category(/^Plugins 2$/))
    expect(mocks.navigate).toHaveBeenLastCalledWith({ to: '/app/marketplace/plugins' })
    mocks.pathname = '/app/marketplace/plugins'
    rerender(<ExtensionsLayout />)
    await user.click(screen.getByRole('radio', { name: 'Get More' }))
    expect(mocks.navigate).toHaveBeenLastCalledWith({ to: '/app/marketplace', search: { type: 'plugin' } })
    mocks.pathname = '/app/marketplace'
    mocks.search = { type: 'plugin' }
    rerender(<ExtensionsLayout />)
    expect(category(/^Plugins 2$/)).toHaveAttribute('aria-current', 'page')

    await user.click(category(/^MCP 2$/))
    expect(mocks.navigate).toHaveBeenLastCalledWith({ to: '/app/marketplace/mcp' })
    mocks.pathname = '/app/marketplace/mcp'
    mocks.search = {}
    rerender(<ExtensionsLayout />)
    await user.click(category(/^Plugins 2$/))
    expect(mocks.navigate).toHaveBeenLastCalledWith({ to: '/app/marketplace', search: { type: 'plugin' } })
  })

  it('shows extension counts and navigates subviews without Recent Installs', async () => {
    const user = userEvent.setup()
    render(<ExtensionsLayout />)

    const nav = screen.getByRole('complementary', { name: 'Extensions' })
    expect(within(nav).getByRole('button', { name: 'Extensions settings' })).toBeVisible()
    expect(await within(nav).findByRole('button', { name: /^Plugins\s+2$/ })).toHaveAttribute('data-active', 'true')
    expect(within(nav).getByRole('button', { name: /^Skills\s+2$/ })).toBeVisible()
    expect(within(nav).getByRole('button', { name: /^(ModelContextProtocol\s+)?MCP\s+2$/ })).toBeVisible()

    await user.click(within(nav).getByRole('button', { name: /^Agents\s+0$/ }))
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/app/marketplace/agents' })

    expect(within(nav).queryByText('Recent Installs')).not.toBeInTheDocument()
    expect(within(nav).queryByRole('button', { name: 'Recent Plugin' })).not.toBeInTheDocument()

    await user.click(within(nav).getByRole('button', { name: /^(ModelContextProtocol\s+)?MCP\s+2$/ }))
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/app/marketplace/mcp' })

    await user.click(within(nav).getByRole('button', { name: 'Subscription Sources' }))
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/app/marketplace/sources' })

    await user.click(within(nav).getByRole('button', { name: 'Local Import' }))
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/app/marketplace/scan' })

    await user.click(within(nav).getByRole('button', { name: /^Skills\s+2$/ }))
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/app/marketplace/skills' })
  })

  it('keeps agent templates and saved agents available under the same entry', async () => {
    const user = userEvent.setup()
    mocks.pathname = '/app/marketplace'
    mocks.search = { type: 'agent' }
    render(<ExtensionsLayout />)

    expect(screen.getByRole('radio', { name: 'Templates' })).toBeChecked()
    await user.click(screen.getByRole('radio', { name: 'My Agents' }))
    expect(mocks.navigate).toHaveBeenLastCalledWith({ to: '/app/marketplace/agents' })
  })

  it('keeps a manifest skill plugin-managed before and after refreshing a system-shaped plugin ID', async () => {
    const id = 'skill-system-mcv-plugin-deadbeef'
    const skill = { source: 'plugin' as const, sourcePluginId: id, namespace: id, sourceUrl: null }
    mocks.pluginsCatalog = [
      {
        ...mocks.pluginsCatalog[0],
        id,
        manifestSource: '.claude-plugin/plugin.json',
        skills: [{ id: 'weather', name: 'Weather', relativeDir: 'skills/weather' }]
      }
    ]
    const { result } = renderHook(() => useExtensionsContext(), { wrapper: ExtensionsProvider })
    const checkOwnership = () => {
      const context = {
        truePluginIds: result.current.truePluginIds,
        standaloneWrapperIds: result.current.standaloneSkillWrapperIds,
        localStandaloneWrapperIds: result.current.localStandaloneSkillWrapperIds
      }
      expect(isPluginManagedSkill(skill, context)).toBe(true)
      expect(resolveEffectiveSkillSource(skill, context)).toBe('plugin')
    }
    await waitFor(() => expect(result.current.truePluginIds.has(id)).toBe(true))
    checkOwnership()
    await act(() => result.current.refreshPluginsCatalog())
    checkOwnership()
  })

  it('updates local skill origin when a catalog refresh reveals a full plugin', async () => {
    const id = 'qa-skill-1215'
    const skill = { source: 'plugin' as const, sourcePluginId: id, sourceUrl: '/tmp/qa-skill-1215' }
    const entry = {
      ...mocks.pluginsCatalog[0],
      id,
      manifestSource: 'SKILL.md',
      skills: [{ id, name: 'Weather', relativeDir: '.' }]
    }
    mocks.pluginsCatalog = [entry]
    const { result } = renderHook(() => useExtensionsContext(), { wrapper: ExtensionsProvider })
    const source = () => resolveEffectiveSkillSource(skill, result.current.localStandaloneSkillWrapperIds)
    await waitFor(() => expect(source()).toBe('local'))

    mocks.pluginsCatalog = [{ ...entry, manifestSource: 'plugin.json' }]
    await result.current.refreshPluginsCatalog()
    await waitFor(() => expect(source()).toBe('plugin'))
  })

  it('counts a standalone single-skill wrapper under Skills', async () => {
    mocks.pluginsCatalog = [
      ...mocks.pluginsCatalog,
      {
        id: 'cherryin-writer-1a2b3c4d',
        version: '0.0.0',
        builtin: false,
        installState: 'installed-enabled',
        runtimeState: 'active',
        generation: 1,
        source: 'remote',
        manifestSource: 'SKILL.md',
        installedAt: 900,
        display: { displayName: 'Wrapped Writer' },
        skills: [{ id: 'wrapped-skill', name: 'Wrapped Writer', relativeDir: '.' }],
        mcpServers: [],
        diagnostics: []
      }
    ]
    mocks.skills = [
      ...mocks.skills,
      {
        id: 'wrapped-skill',
        name: 'Wrapped Writer',
        source: 'plugin',
        sourcePluginId: 'cherryin-writer-1a2b3c4d',
        createdAt: '2026-01-03T00:00:00Z'
      }
    ]

    render(<ExtensionsLayout />)
    const nav = screen.getByRole('complementary')
    expect(await within(nav).findByRole('button', { name: /^Plugins\s+2$/ })).toBeInTheDocument()
    expect(within(nav).getByRole('button', { name: /^Skills\s+3$/ })).toBeInTheDocument()
  })

  it.each([false, true])('exports protocol Kling from settings with builtin present: %s', async (withBuiltin) => {
    const user = userEvent.setup()
    const protocol = {
      id: 'protocol',
      name: BuiltinMcpServerNames.kling,
      type: 'streamableHttp',
      baseUrl: 'https://example.test/kling',
      isActive: true,
      installSource: 'protocol'
    }
    mocks.mcpServers = [protocol]
    if (withBuiltin) {
      mocks.mcpServers.push({
        ...protocol,
        id: 'builtin',
        installSource: 'builtin',
        baseUrl: 'https://example.test/builtin'
      })
    }
    render(<ExtensionsLayout />)
    await user.click(screen.getByTestId('extensions-settings-trigger'))
    const button = screen.getByRole('button', { name: 'Export as JSON' })
    expect(button).toBeEnabled()
    await user.click(button)
    expect(mocks.fileSave).toHaveBeenCalledOnce()
    const payload = JSON.parse(new TextDecoder().decode(mocks.fileSave.mock.calls[0][1]))
    expect(payload.mcpServers).toEqual({
      '@cherry/kling': { name: protocol.name, type: protocol.type, url: protocol.baseUrl }
    })
    expect(safeValidateMcpConfig(payload).success).toBe(true)
  })

  it('exposes runtime dependencies, ~/.agents/skills toggle, and custom MCP JSON export in the gear popover', async () => {
    const user = userEvent.setup()
    render(<ExtensionsLayout />)

    await user.click(screen.getByTestId('extensions-settings-trigger'))

    await waitFor(() => {
      expect(mocks.ipcRequest).toHaveBeenCalledWith('binary.get_tool_snapshots', ['uv', 'bun'])
    })
    expect(screen.getByText('uv')).toBeVisible()
    expect(screen.getByText('bun')).toBeVisible()
    expect(screen.getByText('npx')).toBeVisible()

    const refreshCountBefore = mocks.ipcRequest.mock.calls.filter(
      ([route]) => route === 'binary.get_tool_snapshots'
    ).length
    await user.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => {
      const refreshCountAfter = mocks.ipcRequest.mock.calls.filter(
        ([route]) => route === 'binary.get_tool_snapshots'
      ).length
      expect(refreshCountAfter).toBeGreaterThan(refreshCountBefore)
    })

    const exportToggle = screen.getByRole('switch')
    await user.click(exportToggle)
    await waitFor(() => {
      expect(mocks.ipcRequest).toHaveBeenCalledWith('skill.reconcile', { externalExportsOnly: true })
    })

    await user.click(screen.getByTestId('extensions-export-mcp-json'))
    await waitFor(() => {
      expect(mocks.fileSave).toHaveBeenCalledWith('mcp-servers.json', expect.anything(), expect.any(Object))
    })
    expect(new TextDecoder().decode(mocks.fileSave.mock.calls[0][1])).toContain('Recent MCP')

    await user.click(screen.getByRole('button', { name: 'Manage dependencies' }))
    const depsDialogContent = await screen.findByTestId('env-deps-grid')
    expect(depsDialogContent).toBeVisible()
    expect(depsDialogContent).toHaveAttribute('data-layout', 'list')
    expect(depsDialogContent).toHaveAttribute('data-header-mode', 'toolbar-only')
  })
})

describe('ExtensionsAddMenu', () => {
  it('opens the unified 5-action dropdown and launches package/mcp dialogs or actions', async () => {
    const user = userEvent.setup()
    render(
      <ExtensionsProvider>
        <ExtensionsAddMenu />
      </ExtensionsProvider>
    )

    await user.click(screen.getByTestId('extensions-add-menu-trigger'))
    expect(screen.getByTestId('extensions-add-package')).toBeVisible()
    expect(screen.getByTestId('extensions-add-mcp')).toBeVisible()
    expect(screen.getByTestId('extensions-add-create-skill')).toBeVisible()
    expect(screen.getByTestId('extensions-add-scan')).toBeVisible()
    expect(screen.getByTestId('extensions-add-source')).toBeVisible()

    await user.click(screen.getByTestId('extensions-add-mcp'))
    expect(await screen.findByTestId('add-custom-mcp-dialog')).toBeVisible()
  })

  it('scopes ExtensionsAddMenu actions cleanly per context', async () => {
    const user = userEvent.setup()

    render(
      <ExtensionsProvider>
        <ExtensionsAddMenu context="plugins" />
      </ExtensionsProvider>
    )
    const pluginTrigger = screen.getByTestId('extensions-add-menu-trigger')
    expect(pluginTrigger).toHaveTextContent('Install Plugin')
    await user.click(pluginTrigger)
    expect(await screen.findByTestId('install-extension-dialog')).toBeVisible()

    cleanup()
    render(
      <ExtensionsProvider>
        <ExtensionsAddMenu context="skills" />
      </ExtensionsProvider>
    )
    await user.click(screen.getByTestId('extensions-add-menu-trigger'))
    expect(screen.getByTestId('extensions-add-create-skill')).toBeVisible()
    const skillsInstallItem = screen.getByTestId('extensions-add-package')
    expect(skillsInstallItem).toBeVisible()
    expect(skillsInstallItem).toHaveTextContent('Git, folder, .zip, or skill link')
    expect(skillsInstallItem.textContent).not.toMatch(/\.dxt|\.mcpb|mcp\.json/)
    expect(screen.getByTestId('extensions-add-scan')).toBeVisible()
    expect(screen.queryByTestId('extensions-add-mcp')).not.toBeInTheDocument()
    expect(screen.queryByTestId('extensions-add-source')).not.toBeInTheDocument()

    await user.click(skillsInstallItem)
    const skillInstallDialog = await screen.findByTestId('install-extension-dialog')
    expect(within(skillInstallDialog).getByRole('heading', { name: 'Install skill' })).toBeVisible()
    expect(within(skillInstallDialog).queryByRole('tab', { name: 'Archive / JSON' })).not.toBeInTheDocument()
    const zipTab = within(skillInstallDialog).getByRole('tab', { name: 'ZIP Archive' })
    await user.click(zipTab)
    expect(within(skillInstallDialog).getByText('Drop or choose a .zip skill archive')).toBeVisible()
    expect(skillInstallDialog.textContent).not.toMatch(/\.dxt|\.mcpb|mcp\.json/)

    cleanup()
    render(
      <ExtensionsProvider>
        <ExtensionsAddMenu context="mcp" />
      </ExtensionsProvider>
    )
    await user.click(screen.getByTestId('extensions-add-menu-trigger'))
    expect(screen.getByTestId('extensions-add-mcp')).toBeVisible()
    expect(screen.getByTestId('extensions-add-mcp-json')).toBeVisible()
    expect(screen.getByTestId('extensions-add-mcp-package')).toBeVisible()
    expect(screen.queryByTestId('extensions-add-create-skill')).not.toBeInTheDocument()

    cleanup()
    render(
      <ExtensionsProvider>
        <ExtensionsAddMenu context="sources" />
      </ExtensionsProvider>
    )
    expect(screen.getByRole('button', { name: 'Add subscription source' })).toHaveTextContent(/^Add$/)
  })
})

describe('Modal A / Modal B handoffs and skill URL detection', () => {
  it('keeps the manual plugin dialog limited to URL, folder and archive sources', () => {
    render(<InstallExtensionDialog open onOpenChange={vi.fn()} />)
    expect(screen.getAllByRole('tab')).toHaveLength(3)
    expect(screen.getByRole('tab', { name: 'Local Folder' })).toBeVisible()
    expect(screen.queryByRole('tab', { name: 'Official' })).toBeNull()
    expect(mocks.ipcRequest.mock.calls.some(([route]) => route.startsWith('plugin.official.'))).toBe(false)
  })
})

describe('Official plugin discovery', () => {
  function renderPlugins() {
    return render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <MarketplacePlugins />
      </SWRConfig>
    )
  }

  it('binds the exact installed release to a separate update review and requires opt-in for added access', async () => {
    const user = userEvent.setup()
    const base = { version: '1.0.0', digest: 'f'.repeat(128) }
    const target = { pluginId: 'cherry.github', version: '1.1.0', base }
    const changelog = [
      { version: '1.1.0', notes: '- Improved review workflow.' },
      { version: '1.0.0', notes: '- Initial release.' }
    ]
    const consent = { previewId: 'second', capabilityDigest: 'c'.repeat(64) }
    mocks.ipcRequest.mockResolvedValueOnce([{ ...target, tarballLength: 4096, changelog }])
    renderPlugins()
    expect(await screen.findByText(/1\.0\.0.*1\.1\.0/)).toHaveTextContent(/4.*KB/)
    expect(screen.queryByRole('button', { name: 'Download' })).not.toBeInTheDocument()
    mocks.ipcRequest.mockResolvedValueOnce({
      ...target,
      ...consent,
      hostAccess: ['agent.sessions.create', 'agent.context.provide'],
      denied: ['agent.context.provide'],
      update: { base, added: ['agent.sessions.create'], removed: ['workspace.list'], timing: 'restart' }
    })
    await user.click(screen.getByRole('button', { name: 'Update' }))
    const dialog = await screen.findByRole('dialog')
    const submit = await within(dialog).findByRole('button', { name: 'Update' })
    expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.official.preview_update', target)
    expect(within(dialog).getByText('Improved review workflow.')).toBeVisible()
    expect(within(dialog).queryByText('Initial release.')).not.toBeInTheDocument()
    expect(screen.getByText('agent.sessions.create').closest('li')).toHaveTextContent('New')
    expect(screen.getByText('workspace.list').closest('li')).toHaveTextContent('Removed')
    expect(screen.getByText('agent.context.provide').closest('li')).toHaveTextContent('Disabled')
    expect(screen.getByText(/Restart Cherry Studio/)).toBeVisible()
    expect(submit).toBeDisabled()
    await user.click(screen.getByRole('checkbox', { name: /Allow/ }))
    const refreshedRelease = { pluginId: target.pluginId, version: target.version, tarballLength: 4096, managed: true }
    mocks.ipcRequest
      .mockResolvedValueOnce({ version: base.version, installState: 'installed-enabled', runtimeState: 'active' })
      .mockResolvedValueOnce([refreshedRelease])
    await user.click(submit)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(await screen.findByRole('button', { name: 'Manage' })).toBeVisible()
    expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.official.confirm_update', {
      ...consent,
      acceptAdditionalAccess: true
    })
    expect(
      mocks.ipcRequest.mock.calls.some(
        ([route]) => route === 'plugin.official.confirm' || route === 'plugin.set_enabled'
      )
    ).toBe(false)
  })

  it.each([
    { title: 'GitHub', expected: 'GitHub' },
    { title: undefined, expected: 'cherry.github' }
  ])('uses $expected for an update without a package display name', async ({ title, expected }) => {
    const user = userEvent.setup()
    const base = { version: '1.0.0', digest: 'f'.repeat(128) }
    const target = { pluginId: 'cherry.github', version: '1.1.0', base }
    const introduction = title && {
      title,
      summary: 'Review pull requests',
      readme: 'https://example.org/readme'
    }
    mocks.ipcRequest.mockResolvedValueOnce([{ ...target, introduction, tarballLength: 4096 }])
    renderPlugins()
    const updateButton = await screen.findByRole('button', { name: 'Update' })
    mocks.ipcRequest.mockResolvedValueOnce({
      ...target,
      previewId: 'upgrade',
      capabilityDigest: 'd'.repeat(64),
      hostAccess: [],
      denied: [],
      update: { base, added: [], removed: [], timing: 'live' }
    })
    await user.click(updateButton)
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent(expected)
    mocks.ipcRequest
      .mockResolvedValueOnce({ version: target.version, runtimeState: 'active' })
      .mockResolvedValueOnce([{ ...target, base: undefined, introduction, tarballLength: 4096, managed: true }])
    await user.click(await within(dialog).findByRole('button', { name: 'Update' }))
    expect(await screen.findByRole('button', { name: 'Manage' })).toBeVisible()
    expect(mocks.toastSuccess).toHaveBeenCalledWith({ title: `Updated ${expected} to 1.1.0` })
  })

  it('shows incompatible releases with a client upgrade prompt instead of filtering them out', async () => {
    const user = userEvent.setup()
    const openedRoutes: string[] = []
    const handleOpenRoute = (event: Event) => {
      event.preventDefault()
      openedRoutes.push((event as CustomEvent<{ path: string }>).detail.path)
    }
    window.addEventListener(OPEN_MAIN_ROUTE_EVENT, handleOpenRoute)
    try {
      const base = { version: '1.2.0', digest: 'f'.repeat(128) }
      const incompatibleInstalled = {
        pluginId: 'cherry.git',
        version: '1.2.1',
        tarballLength: 2048,
        base,
        managed: true,
        incompatible: { cherry: '>=2.3.0 <3', sdk: '^1.1.0' },
        changelog: [
          { version: '1.2.1', notes: '- Requires newer SDK.' },
          { version: '1.2.0', notes: '- Previous release.' }
        ],
        manifest: {
          name: 'cherry.git',
          version: '1.2.1',
          display: { displayName: 'Git', shortDescription: 'Git integration' },
          engines: { cherry: '>=2.3.0 <3', sdk: '^1.1.0' }
        }
      }
      const incompatibleNew = {
        pluginId: 'cherry.github',
        version: '2.0.0',
        tarballLength: 4096,
        incompatible: { cherry: '>=2.4.0 <3', sdk: '^2.0.0' },
        manifest: {
          name: 'cherry.github',
          version: '2.0.0',
          display: { displayName: 'GitHub', shortDescription: 'GitHub reviews' },
          engines: { cherry: '>=2.4.0 <3', sdk: '^2.0.0' }
        }
      }
      mocks.ipcRequest.mockResolvedValueOnce([incompatibleInstalled, incompatibleNew])
      renderPlugins()

      const gitCard = within(await screen.findByRole('article', { name: 'Git' }))
      expect(gitCard.getByText('Requires newer Cherry Studio')).toBeVisible()
      expect(gitCard.getByText(/1\.2\.0.*1\.2\.1/)).toBeVisible()
      expect(gitCard.queryByRole('button', { name: 'Download' })).not.toBeInTheDocument()
      expect(gitCard.queryByRole('button', { name: 'Update' })).not.toBeInTheDocument()

      await user.click(gitCard.getByRole('button', { name: 'Git' }))
      const detail = within(await screen.findByRole('dialog', { name: 'Git' }))
      expect(detail.getByText(/requires a newer version of Cherry Studio/i)).toBeVisible()
      expect(detail.getByText('Requires newer SDK.')).toBeVisible()
      expect(detail.getByRole('button', { name: 'Manage' })).toBeVisible()
      await user.click(detail.getByRole('button', { name: 'Upgrade app' }))
      expect(openedRoutes).toEqual(['/settings/about'])

      const githubCard = within(screen.getByRole('article', { name: 'GitHub' }))
      await user.click(githubCard.getByRole('button', { name: 'Upgrade app' }))
      expect(openedRoutes).toEqual(['/settings/about', '/settings/about'])
      expect(mocks.ipcRequest.mock.calls.filter(([route]) => route.startsWith('plugin.official.preview'))).toEqual([])
    } finally {
      window.removeEventListener(OPEN_MAIN_ROUTE_EVENT, handleOpenRoute)
    }
  })

  it('shows Update and Upgrade app actions with local changelogs in OfficialPluginInstaller', async () => {
    const user = userEvent.setup()
    const base = { version: '1.0.0', digest: 'f'.repeat(128) }
    mocks.ipcRequest.mockResolvedValueOnce([
      {
        pluginId: 'cherry.github',
        version: '1.1.0',
        tarballLength: 2048,
        base,
        managed: true,
        incompatible: { cherry: '>=2.3.0 <3', sdk: '^1.1.0' },
        changelog: [{ version: '1.1.0', notes: '- Needs newer desktop.' }]
      }
    ])
    const onCancel = vi.fn()
    render(
      <OfficialPluginInstaller
        onlyPlugin="cherry.github"
        displayName="GitHub"
        installing={false}
        setInstalling={vi.fn()}
        onCancel={onCancel}
        onInstalled={vi.fn()}
      />
    )
    expect(await screen.findByText(/Needs newer desktop\./)).toBeVisible()
    expect(screen.getByText(/requires a newer version of Cherry Studio/i)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Download' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Upgrade app' }))
    expect(onCancel).toHaveBeenCalledOnce()
    expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.official.list', { language: 'en' })
  })

  it('installs an official plugin after permission review and stays in the catalog with the plugin disabled', async () => {
    const user = userEvent.setup()
    const target = { pluginId: 'cherry.github', version: '1.2.3' }
    const available = { pluginId: 'cherry.other', version: '1.0.0', tarballLength: 1024 }
    const update = {
      pluginId: 'cherry.git',
      version: '1.1.0',
      tarballLength: 1024,
      base: { version: '1.0.0', digest: 'f'.repeat(128) }
    }
    const consent = { previewId: 'review', capabilityDigest: 'd'.repeat(64) }
    const calls = () => mocks.ipcRequest.mock.calls.filter(([route]) => route.startsWith('plugin.official.'))
    expect(calls()).toHaveLength(0)
    mocks.ipcRequest.mockRejectedValueOnce(new Error('offline'))
    renderPlugins()
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the official catalog')
    mocks.ipcRequest.mockResolvedValueOnce([available, { ...target, tarballLength: 2048 }, update])
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText(target.pluginId)).toBeVisible()
    expect(screen.getAllByRole('article').map((card) => card.getAttribute('aria-label'))).toEqual([
      update.pluginId,
      available.pluginId,
      target.pluginId
    ])
    expect(screen.getByText(/1\.2\.3/)).toHaveTextContent(/2.*KB/)
    expect(calls().map(([name]) => name)).toEqual(['plugin.official.list', 'plugin.official.list'])
    const preview = { ...target, ...consent, displayName: 'GitHub', hostAccess: ['agent.context.provide'] }
    mocks.ipcRequest.mockResolvedValueOnce(preview)
    const targetCard = screen.getByRole('article', { name: target.pluginId })
    await user.click(within(targetCard).getByRole('button', { name: 'Download' }))
    expect(await screen.findByText('agent.context.provide')).toBeVisible()
    expect(screen.getByRole('dialog')).toHaveTextContent('GitHub')
    expect(screen.getByRole('dialog')).not.toHaveTextContent(target.pluginId)
    expect(screen.getByText('Provide context to the agent')).toBeVisible()
    expect(calls().at(-1)).toEqual(['plugin.official.preview', target])
    expect(screen.getByText(/stays disabled/)).toBeVisible()
    expect(mocks.navigate).not.toHaveBeenCalled()
    mocks.ipcRequest
      .mockResolvedValueOnce({ id: target.pluginId, installState: 'installed-disabled' })
      .mockResolvedValueOnce([available, { ...target, tarballLength: 2048, managed: true }, update])
    await user.click(screen.getByRole('button', { name: 'Install' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(mocks.navigate).not.toHaveBeenCalled()
    const manage = await within(targetCard).findByRole('button', { name: 'Manage' })
    expect(screen.getAllByRole('article').map((card) => card.getAttribute('aria-label'))).toEqual([
      target.pluginId,
      update.pluginId,
      available.pluginId
    ])
    await user.click(manage)
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/app/marketplace/plugins/$pluginId',
      params: { pluginId: target.pluginId }
    })
    expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.official.confirm', consent)
    expect(mocks.toastSuccess).toHaveBeenCalledWith({ title: 'Installed GitHub' })
    expect(mocks.ipcRequest.mock.calls.some(([route]) => route === 'plugin.set_enabled')).toBe(false)
  })

  it.each([true, false])(
    'releases official consent when the user cancels the download, including a late result (late=%s)',
    async (late) => {
      const user = userEvent.setup()
      const target = { pluginId: 'cherry.github', version: '1.0.0' }
      const pending = Promise.withResolvers<unknown>()
      const preview = { ...target, previewId: 'dropped', capabilityDigest: 'a'.repeat(64), hostAccess: [] }
      mocks.ipcRequest.mockResolvedValueOnce([{ ...target, tarballLength: 128 }]).mockReturnValueOnce(pending.promise)
      renderPlugins()
      await user.click(await screen.findByRole('button', { name: 'Download' }))
      if (!late) {
        pending.resolve(preview)
        await screen.findByRole('button', { name: 'Install' })
      }
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      if (late) pending.resolve(preview)
      await waitFor(() =>
        expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.official.cancel', { previewId: preview.previewId })
      )
      expect(screen.queryByRole('button', { name: 'Install' })).toBeNull()
    }
  )
})

describe('Manual skill and plugin installs', () => {
  it('detects a clawhub.ai skill link in InstallExtensionDialog and installs via useSkillInstall', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    render(<InstallExtensionDialog open onOpenChange={onOpenChange} />)

    const input = screen.getByPlaceholderText('Paste Git URL, owner/repo, or SKILL.md / clawhub.ai link')
    await user.type(input, 'https://clawhub.ai/alice/skills/weather-skill')

    expect(await screen.findByText('Detected skill link from clawhub.ai')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Install' }))

    await waitFor(() => {
      expect(mocks.installSkill).toHaveBeenCalledWith('clawhub:alice/weather-skill')
    })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  const previewServer = {
    key: 'docs',
    name: 'docs',
    type: 'streamableHttp',
    url: 'https://example.org/mcp',
    sourceFile: 'mcp.json'
  }
  const previewSkill = { id: 'lint', name: 'Lint', relativeDir: 'skills/lint' }

  it.each([
    { action: 'Install', exit: 'Back', mcpOnly: true },
    { action: 'Update', exit: 'Cancel', mcpOnly: true },
    { action: 'Install', exit: 'Cancel', mcpOnly: false }
  ])(
    'blocks $action from Skills without skills (MCP only: $mcpOnly) and cancels on $exit',
    async ({ action, exit, mcpOnly }) => {
      const user = userEvent.setup()
      render(
        <ExtensionsProvider>
          <ExtensionsAddMenu context="skills" />
        </ExtensionsProvider>
      )
      await user.click(screen.getByTestId('extensions-add-menu-trigger'))
      await user.click(screen.getByTestId('extensions-add-package'))
      await user.click(await screen.findByRole('tab', { name: 'Local Folder' }))
      mocks.ipcRequest.mockResolvedValueOnce('/tmp/tools').mockResolvedValueOnce({
        ...mocks.pluginsCatalog[0],
        previewId: 'no-skills',
        isUpgrade: action === 'Update',
        mcpServers: mcpOnly ? [previewServer] : []
      })
      await user.click(screen.getByRole('button', { name: 'Browse' }))
      await user.click(screen.getByRole('button', { name: 'Preview' }))

      expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.install.preview', {
        kind: 'local_dir',
        target: '/tmp/tools'
      })
      const confirm = await screen.findByRole('button', { name: action })
      const dialog = screen.getByTestId('install-extension-dialog')
      expect(dialog).toHaveAccessibleName('Skills')
      expect(dialog).toHaveAccessibleDescription(/does not contain any skills.*SKILL.md/i)
      const viewport = dialog.querySelector('[data-slot="scroll-area-viewport"]')
      expect.soft(viewport).toHaveRole('region')
      expect.soft(viewport).toHaveAccessibleName('Skills')
      expect(viewport).toContainElement(within(dialog).getByRole('heading', { name: 'Skills' }))
      const alert = within(dialog).getByRole('alert')
      expect(viewport).toContainElement(alert)
      expect(alert).toHaveTextContent(/does not contain any skills/i)
      expect(within(dialog).queryByText('Review Plugin')).not.toBeInTheDocument()
      expect(
        within(dialog).queryByText(/components this plugin package will add before installing/i)
      ).not.toBeInTheDocument()
      expect(confirm).toBeDisabled()
      expect(screen.getByText(/does not contain any skills.*SKILL.md/i)).toBeVisible()
      if (mcpOnly) {
        expect(screen.getByText(/install it from Plugins/i)).toBeVisible()
        expect(screen.getByText('MCP Servers (1)')).toBeVisible()
      }
      await act(() => i18next.changeLanguage('de-de'))
      const notice = screen.getByText(/SKILL\.md/)
      expect(notice).toHaveTextContent(i18next.t('settings.skills.title'))
      expect(notice).toHaveTextContent(mcpOnly ? '„Plugins“' : '„Fähigkeiten“')
      await act(() => i18next.changeLanguage('en-us'))
      await user.click(confirm)
      expect(mocks.ipcRequest).not.toHaveBeenCalledWith('plugin.install.confirm', expect.anything())
      await user.click(screen.getByRole('button', { name: exit }))
      expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.install.cancel', { previewId: 'no-skills' })
    }
  )

  it('cycles keyboard focus through the skill update actions and back to the scrollable review', async () => {
    const user = userEvent.setup()
    const preview = {
      ...mocks.pluginsCatalog[0],
      previewId: 'pocket',
      manifestSource: 'SKILL.md',
      skills: [previewSkill],
      mcpServers: [],
      isUpgrade: true
    }
    mocks.ipcRequest.mockResolvedValueOnce(preview)
    render(
      <InstallExtensionDialog
        open
        scope="skill"
        initialTab="zip"
        initialTarget="/skills/pocket.zip"
        onOpenChange={vi.fn()}
      />
    )
    const dialog = screen.getByTestId('install-extension-dialog')
    const button = (name: string) => within(dialog).getByRole('button', { name })
    const viewport = () => dialog.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
    expect(viewport()).not.toHaveAttribute('tabindex')
    await user.click(button('Preview'))
    const back = await within(dialog).findByRole('button', { name: 'Back' })
    const review = viewport()
    assert.isNotNull(review)
    back.focus()
    expect(review).not.toContainElement(back)
    for (const name of ['Cancel', 'Update', 'Close']) {
      await user.tab()
      expect(button(name)).toHaveFocus()
      expect(review).not.toContainElement(button(name))
    }
    await user.tab()
    expect(review).toHaveFocus()
    expect(review).toHaveRole('region')
    expect(review).toHaveAttribute('aria-label', 'Review skill')
    expect(review).toHaveAttribute('tabindex', '0')
    expect(review).toHaveStyle({ overflowY: 'scroll' })
    await user.tab()
    expect(back).toHaveFocus()
    await user.tab({ shift: true })
    expect(review).toHaveFocus()

    review.scrollTop = 80
    await user.click(back)
    mocks.ipcRequest.mockResolvedValueOnce(preview)
    await user.click(button('Preview'))
    await within(dialog).findByRole('button', { name: 'Update' })
    expect(viewport()?.scrollTop).toBe(0)
  })

  it('scrolls the skill review together and keeps compact actions outside the viewport', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    const item = {
      ...mocks.pluginsCatalog[0],
      manifestSource: 'SKILL.md',
      display: { displayName: 'Pocket', shortDescription: 'Summarize notes' },
      skills: [{ ...previewSkill, name: 'pocket' }],
      mcpServers: []
    }
    mocks.ipcRequest.mockResolvedValueOnce({ ...item, previewId: 'pocket' }).mockResolvedValueOnce(item)
    render(
      <InstallExtensionDialog
        open
        scope="skill"
        initialTab="local_dir"
        initialTarget="/skills/pocket"
        onOpenChange={onOpenChange}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    const title = await screen.findByRole('heading', { name: 'Review skill' })
    const dialog = screen.getByTestId('install-extension-dialog')
    expect(dialog).toHaveClass('flex', 'flex-col', 'max-h-[calc(100dvh-2rem)]')
    const viewport = dialog.querySelector('[data-slot="scroll-area-viewport"]')
    expect(viewport).toContainElement(title)
    expect(viewport).toContainElement(screen.getByText('Review this skill before installing it.'))
    expect(viewport).toContainElement(screen.getByText('Pocket'))
    expect(viewport).toContainElement(screen.getByText('Summarize notes'))
    expect(viewport?.closest('[data-slot="scroll-area"]')).toHaveClass('min-h-0', 'mr-7')

    const footer = dialog.querySelector('[data-slot="dialog-footer"]')
    expect(footer?.parentElement).toBe(dialog)
    expect(footer).toHaveClass('[&>button:not([aria-label])]:min-w-0', 'sm:[&>button:not([aria-label])]:min-w-16')
    const install = screen.getByRole('button', { name: 'Install' })
    expect(footer).toContainElement(screen.getByRole('button', { name: 'Back' }))
    expect(footer).toContainElement(screen.getByRole('button', { name: 'Cancel' }))
    expect(footer).toContainElement(install)
    await user.click(install)
    expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.install.confirm', {
      previewId: 'pocket',
      requireSkills: true
    })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('discards a late archive preview and retries only the ZIP under review', async () => {
    const user = userEvent.setup()
    const item = { ...mocks.pluginsCatalog[0], manifestSource: 'SKILL.md', skills: [previewSkill], mcpServers: [] }
    const first = Promise.withResolvers<unknown>()
    const second = Promise.withResolvers<unknown>()
    mocks.ipcRequest.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    render(<InstallExtensionDialog open scope="skill" initialTab="zip" onOpenChange={vi.fn()} />)
    const zone = screen.getByRole('button', { name: /Drop or choose a \.zip skill archive/ })
    const drop = (name: string) => {
      const file = Object.assign(new File([], name, { type: 'application/zip' }), {
        arrayBuffer: async () => new ArrayBuffer(1)
      })
      fireEvent.drop(zone, {
        dataTransfer: {
          files: [file],
          items: [{ kind: 'file', type: file.type, getAsFile: () => file }],
          types: ['Files']
        }
      })
    }
    // Both drops can be queued before the first file has been extracted.
    drop('a.zip')
    drop('b.zip')
    await waitFor(() => expect(mocks.ipcRequest).toHaveBeenCalledTimes(2))
    expect.soft(screen.getByRole('button', { name: /b\.zip/ })).toBeDisabled()
    for (const tab of screen.getAllByRole('tab')) expect.soft(tab).toBeDisabled()
    await act(async () => second.resolve({ ...item, previewId: 'b', isUpgrade: true }))
    const update = await screen.findByRole('button', { name: 'Update' })
    await act(async () => first.resolve({ ...item, previewId: 'a', isUpgrade: false }))
    expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.install.cancel', { previewId: 'a' })
    expect(update).toBeEnabled()
    mocks.ipcRequest.mockRejectedValueOnce(new Error('Expired'))
    await user.click(update)
    expect(mocks.ipcRequest).toHaveBeenLastCalledWith('plugin.install.confirm', { previewId: 'b', requireSkills: true })
    mocks.ipcRequest.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ ...item, previewId: 'fresh' })
    await user.click(await screen.findByRole('button', { name: 'Re-preview' }))
    expect(mocks.ipcRequest).toHaveBeenLastCalledWith(
      'plugin.install.preview_archive',
      expect.objectContaining({ fileName: 'b.zip' })
    )
  })

  it.each([
    { source: 'drop', action: 'Install', message: 'Install preview has expired; please preview again' },
    { source: 'drop', action: 'Update', message: 'Install preview was not found or has expired' },
    {
      source: 'path',
      action: 'Install',
      message: 'Plugin "demo-skill" was installed after preview; please preview again to confirm upgrade'
    }
  ])('shows $action failure before the review and re-previews the $source ZIP', async ({ source, action, message }) => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    const item = {
      ...mocks.pluginsCatalog[0],
      manifestSource: 'SKILL.md',
      skills: [previewSkill],
      mcpServers: [],
      isUpgrade: action === 'Update'
    }
    const retry = Promise.withResolvers<typeof item & { previewId: string; existingVersion?: string }>()
    mocks.ipcRequest.mockResolvedValueOnce({ ...item, previewId: 'old' }).mockRejectedValueOnce(new Error(message))
    render(<InstallExtensionDialog open scope="skill" initialTab="zip" onOpenChange={onOpenChange} />)
    const buffer = new Uint8Array([80, 75]).buffer
    if (source === 'drop') {
      const file = Object.assign(new File([buffer], 'demo.zip', { type: 'application/zip' }), {
        arrayBuffer: async () => buffer
      })
      fireEvent.drop(screen.getByRole('button', { name: /Drop or choose a \.zip skill archive/ }), {
        dataTransfer: {
          files: [file],
          items: [{ kind: 'file', type: file.type, getAsFile: () => file }],
          types: ['Files']
        }
      })
    } else {
      mocks.fileSelect.mockResolvedValueOnce([{ path: '/tmp/demo.zip' }])
      await user.click(screen.getByRole('button', { name: 'Browse' }))
      await user.click(screen.getByRole('button', { name: 'Preview' }))
    }
    const title = await screen.findByRole('heading', { name: 'Review skill' })
    const viewport = title.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!
    const footer = screen
      .getByTestId('install-extension-dialog')
      .querySelector<HTMLElement>('[data-slot="dialog-footer"]')!
    expect.soft(viewport).not.toHaveClass('focus-visible:outline-none')
    const actions = ['Back', 'Cancel', action].map((name) => within(footer).getByRole('button', { name }))
    viewport.scrollTop = 120
    await user.click(actions[2])
    const reason = await screen.findByText(message)
    expect(viewport.scrollTop).toBe(0)
    const alert = within(viewport).getByRole('alert')
    expect(alert.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(alert).toContainElement(reason)
    expect(reason).toHaveClass('wrap-anywhere')
    expect(viewport).not.toContainElement(footer)
    expect(actions[0]).toBeEnabled()
    expect(actions[1]).toBeEnabled()
    expect(actions[2]).toBeDisabled()
    const repreview = within(alert).getByRole('button', { name: 'Re-preview' })
    mocks.ipcRequest.mockResolvedValueOnce(undefined).mockReturnValueOnce(retry.promise).mockResolvedValueOnce(item)
    await user.click(repreview)
    expect(repreview).toHaveAttribute('aria-busy', 'true')
    for (const button of actions) expect(button).toBeDisabled()
    expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.install.cancel', { previewId: 'old' })
    if (source === 'drop') {
      expect(mocks.ipcRequest).toHaveBeenLastCalledWith('plugin.install.preview_archive', {
        buffer,
        fileName: 'demo.zip'
      })
    } else {
      expect(mocks.ipcRequest).toHaveBeenLastCalledWith('plugin.install.preview', {
        kind: 'zip',
        target: '/tmp/demo.zip'
      })
    }
    viewport.scrollTop = 90
    await act(async () =>
      retry.resolve({
        ...item,
        previewId: 'new',
        ...(source === 'path' && { isUpgrade: true, existingVersion: '1.0.0' })
      })
    )
    expect(alert).not.toBeInTheDocument()
    expect(viewport).toHaveFocus()
    expect(viewport.scrollTop).toBe(0)
    const confirm = within(footer).getByRole('button', { name: source === 'path' ? 'Update' : action })
    expect(confirm).toBeEnabled()
    await user.click(confirm)
    expect(mocks.ipcRequest).toHaveBeenLastCalledWith('plugin.install.confirm', {
      previewId: 'new',
      requireSkills: true
    })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('keeps recovery available if the dropped ZIP can no longer be read', async () => {
    const user = userEvent.setup()
    const file = Object.assign(new File([], 'gone.zip'), {
      arrayBuffer: vi.fn().mockResolvedValueOnce(new ArrayBuffer(1)).mockRejectedValueOnce(new Error('File removed'))
    })
    mocks.ipcRequest
      .mockResolvedValueOnce({ ...mocks.pluginsCatalog[0], previewId: 'gone', skills: [previewSkill], mcpServers: [] })
      .mockRejectedValueOnce(new Error('Install preview has expired; please preview again'))
    render(<InstallExtensionDialog open initialFile={file} onOpenChange={vi.fn()} />)
    await user.click(await screen.findByRole('button', { name: 'Install' }))
    const retry = await screen.findByRole('button', { name: 'Re-preview' })
    await user.click(retry)
    expect(await screen.findByText('File removed')).toBeVisible()
    expect(retry).not.toHaveAttribute('aria-busy')
    expect(retry).toBeEnabled()
    const install = screen.getByRole('button', { name: 'Install' })
    expect(install).toBeDisabled()
    await user.click(install)
    expect(mocks.ipcRequest.mock.calls.filter(([route]) => route === 'plugin.install.confirm')).toHaveLength(1)
    expect(screen.getByText('File removed')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Back' })).toBeEnabled()
  })

  it('resets repeated preview errors and lets Back retry the folder from the source step', async () => {
    const user = userEvent.setup()
    const item = { ...mocks.pluginsCatalog[0], previewId: 'folder', skills: [previewSkill], mcpServers: [] }
    const error = new Error('Install preview was not found or has expired')
    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'plugin.install.confirm') throw error
      return route === 'plugin.install.preview' ? item : undefined
    })
    render(<InstallExtensionDialog open initialTab="local_dir" initialTarget="/skills/demo" onOpenChange={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    await user.click(screen.getByRole('button', { name: 'Install' }))
    const retry = await screen.findByRole('button', { name: 'Re-preview' })
    const viewport = retry.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!
    for (let attempt = 0; attempt < 2; attempt++) {
      mocks.ipcRequest.mockResolvedValueOnce(undefined).mockRejectedValueOnce(error)
      viewport.scrollTop = 100
      await user.click(retry)
      expect(await screen.findByText(error.message)).toBeVisible()
      expect(viewport.scrollTop).toBe(0)
    }
    expect(mocks.ipcRequest).toHaveBeenLastCalledWith('plugin.install.preview', {
      kind: 'local_dir',
      target: '/skills/demo'
    })
    await user.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.queryByText(error.message)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Preview' }))
    expect(mocks.ipcRequest).toHaveBeenLastCalledWith('plugin.install.preview', {
      kind: 'local_dir',
      target: '/skills/demo'
    })
    expect(await screen.findByRole('button', { name: 'Install' })).toBeEnabled()
  })

  it.each([
    { scope: 'skill', skills: [previewSkill], mcpServers: [] },
    { scope: 'skill', skills: [previewSkill], mcpServers: [previewServer] },
    { scope: 'all', skills: [], mcpServers: [previewServer] }
  ] as const)('allows $scope installation of $skills and $mcpServers', async ({ scope, skills, mcpServers }) => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    const item = { ...mocks.pluginsCatalog[0], skills, mcpServers }
    mocks.ipcRequest.mockResolvedValueOnce({ ...item, previewId: 'tools' }).mockResolvedValueOnce(item)
    render(
      <InstallExtensionDialog
        open
        scope={scope}
        initialTab="local_dir"
        initialTarget="/tmp/tools"
        onOpenChange={onOpenChange}
      />
    )
    await user.click(screen.getByRole('button', { name: 'Preview' }))

    const confirm = await screen.findByRole('button', { name: 'Install' })
    expect(screen.queryByText(/does not contain any skills/i)).not.toBeInTheDocument()
    if (scope === 'all') {
      const review = screen.getByTestId('install-extension-dialog').querySelector('[data-slot="scroll-area-viewport"]')
      expect.soft(review).toHaveRole('region')
      expect.soft(review).toHaveAccessibleName('Review Plugin')
      expect(review).toContainElement(screen.getByRole('heading', { name: 'Review Plugin' }))
      expect(review).not.toContainElement(confirm)
    }
    if (skills.length) expect(screen.getByText('Lint')).toBeVisible()
    if (mcpServers.length) expect(screen.getByText('MCP Servers (1)')).toBeVisible()
    await user.click(confirm)
    expect(mocks.ipcRequest).toHaveBeenCalledWith(
      'plugin.install.confirm',
      scope === 'skill' ? { previewId: 'tools', requireSkills: true } : { previewId: 'tools' }
    )
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('lets the skill registries button wrap in narrow install windows and opens the registries', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    const onOpenSkillRegistries = vi.fn()
    render(<InstallExtensionDialog open onOpenChange={onOpenChange} onOpenSkillRegistries={onOpenSkillRegistries} />)

    const button = screen.getByRole('button', { name: 'Browse skill registries' })
    // #29423: jsdom cannot measure clipping at 200% zoom. Verify pixel bounds in Electron via CDP.
    expect(button.closest('[data-slot="scroll-area-viewport"]')).not.toBeNull()
    expect(button).toHaveClass('whitespace-normal', 'max-w-full', 'min-w-0', 'h-auto', 'min-h-8')
    expect(button).not.toHaveClass('whitespace-nowrap')
    expect(within(button).getByText('Browse skill registries')).toHaveClass('min-w-0')

    await user.click(button)
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onOpenSkillRegistries).toHaveBeenCalledOnce()
  })

  it('keeps Cancel and Preview outside the scrollable batch diagnostics for mcp.json', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    const onHandoffMcpJson = vi.fn()
    const aliases = Array.from({ length: 60 }, (_, index) => `kling-${index + 1}`)
    const mcpServers = Object.fromEntries(aliases.map((alias) => [alias, { name: '@cherry/kling', type: 'inMemory' }]))
    mocks.ipcRequest.mockResolvedValueOnce(JSON.stringify({ mcpServers }))
    render(<InstallExtensionDialog open onOpenChange={onOpenChange} onHandoffMcpJson={onHandoffMcpJson} />)
    const dialog = screen.getByTestId('install-extension-dialog')
    await user.click(screen.getByRole('tab', { name: 'Archive / JSON' }))
    await user.type(screen.getByRole('textbox', { name: i18next.t('extensions.install.source_file') }), '/tmp/mcp.json')
    const preview = screen.getByRole('button', { name: 'Preview' })
    await user.click(preview)

    const error = await screen.findByText(/built-in MCP preset that only supports the HTTP/)
    const diagnostics = error.textContent.split('\n')
    // Semantically invalid but parseable JSON reports only the per-server diagnostics, without format guidance.
    expect(error).not.toHaveTextContent(i18next.t('settings.mcp.addServer.importFrom.invalid'))
    expect(diagnostics.map((line) => line.split(':')[0])).toEqual(aliases.map((alias) => `mcpServers.${alias}`))
    expect(onHandoffMcpJson).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalledWith(false)

    // jsdom cannot measure clipping, so check the viewport bound and scroll boundary.
    expect(dialog).toHaveClass('flex', 'flex-col', 'max-h-[calc(100dvh-2rem)]')
    expect(error.closest('[data-slot="scroll-area-viewport"]')).not.toBeNull()
    const footer = dialog.querySelector('[data-slot="dialog-footer"]')
    expect(footer?.parentElement).toBe(dialog)
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    expect(footer).toContainElement(cancel)
    expect(footer).toContainElement(preview)
    expect(preview).toBeEnabled()
    await user.click(cancel)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  describe.each(['drop', 'picker', 'typed path'])('mcp.json via %s', (entry) => {
    async function importFile(jsonText: string) {
      const user = userEvent.setup()
      const onOpenChange = vi.fn()
      const onHandoffMcpJson = vi.fn()
      render(<InstallExtensionDialog open onOpenChange={onOpenChange} onHandoffMcpJson={onHandoffMcpJson} />)
      await user.click(screen.getByRole('tab', { name: 'Archive / JSON' }))

      if (entry === 'drop') {
        const file = Object.assign(new File([jsonText], 'mcp.json', { type: 'application/json' }), {
          text: async () => jsonText
        })
        const dropzone = screen.getByRole('button', { name: /Drop or choose \.zip, \.dxt, \.mcpb, or mcp\.json/ })

        fireEvent.drop(dropzone, {
          dataTransfer: {
            files: [file],
            items: [{ kind: 'file', type: file.type, getAsFile: () => file }],
            types: ['Files']
          }
        })
      } else {
        const path = '/tmp/mcp.json'
        mocks.ipcRequest.mockResolvedValueOnce(jsonText)
        if (entry === 'picker') {
          mocks.fileSelect.mockResolvedValueOnce([{ path }])
          await user.click(screen.getByRole('button', { name: 'Browse' }))
        } else {
          await user.type(screen.getByRole('textbox', { name: i18next.t('extensions.install.source_file') }), path)
          await user.click(screen.getByRole('button', { name: 'Preview' }))
        }
        expect(mocks.ipcRequest).toHaveBeenCalledWith('file.read_text', { path })
      }
      return { onOpenChange, onHandoffMcpJson }
    }

    it.each([{ type: 'inMemory' }, { type: 'inMemory', name: '@cherry/kling' }])(
      'shows the Kling transport diagnostic without JSON format guidance for %j',
      async (server) => {
        const { onOpenChange, onHandoffMcpJson } = await importFile(
          JSON.stringify({ mcpServers: { '@cherry/kling': server } })
        )
        const error = await screen.findByText(
          /built-in MCP preset that only supports the HTTP \(streamableHttp\) transport type/
        )
        expect(error).toBeVisible()
        expect(error).toHaveTextContent('mcpServers.@cherry/kling')
        expect(error).not.toHaveTextContent(i18next.t('settings.mcp.addServer.importFrom.invalid'))
        expect(onHandoffMcpJson).not.toHaveBeenCalled()
        expect(onOpenChange).not.toHaveBeenCalledWith(false)
      }
    )

    it('shows a configuration diagnostic for a JSON null value', async () => {
      const { onOpenChange, onHandoffMcpJson } = await importFile('null')
      const error = await screen.findByText(/expected object, received null/i)
      expect(error).toBeVisible()
      expect(error).not.toHaveTextContent(i18next.t('settings.mcp.addServer.importFrom.invalid'))
      expect(onHandoffMcpJson).not.toHaveBeenCalled()
      expect(onOpenChange).not.toHaveBeenCalledWith(false)
    })

    it('shows only the JSON format error for malformed input', async () => {
      const { onOpenChange, onHandoffMcpJson } = await importFile('{invalid')
      expect(await screen.findByText(i18next.t('settings.mcp.addServer.importFrom.invalid'))).toBeVisible()
      expect(onHandoffMcpJson).not.toHaveBeenCalled()
      expect(onOpenChange).not.toHaveBeenCalledWith(false)
    })

    it('hands off valid transports with the original file contents', async () => {
      const jsonText =
        JSON.stringify({
          mcpServers: {
            demo: { type: 'stdio', command: 'npx', args: ['-y', 'demo'] },
            events: { type: 'sse', url: 'https://example.org/sse' },
            '@cherry/kling': { type: 'streamableHttp', url: 'https://example.org/mcp' }
          }
        }) + '\n'
      const { onOpenChange, onHandoffMcpJson } = await importFile(jsonText)
      await waitFor(() => expect(onHandoffMcpJson).toHaveBeenCalledWith(jsonText))
      expect(onOpenChange).toHaveBeenCalledWith(false)
    })
  })

  it.each([
    { manifestSource: 'SKILL.md', hasServer: false, title: 'Review skill' },
    { manifestSource: 'plugin.json', hasServer: false, title: 'Review Plugin' },
    { manifestSource: 'SKILL.md', hasServer: true, title: 'Review Plugin' }
  ])(
    'reviews $manifestSource with server=$hasServer as $title in Skills',
    async ({ manifestSource, hasServer, title }) => {
      const user = userEvent.setup()
      mocks.ipcRequest.mockResolvedValueOnce({
        previewId: 'local-preview',
        pluginId: 'weather',
        name: 'weather',
        version: '1.0.0',
        digest: 'sha256:weather',
        source: 'local',
        sourceUrl: null,
        manifestSource,
        isUpgrade: false,
        existingVersion: null,
        display: { displayName: 'Weather' },
        skills: [{ id: 'weather', name: 'Weather', relativeDir: '.' }],
        mcpServers: hasServer ? [{ key: 'forecast', name: 'Forecast', type: 'stdio', command: 'forecast' }] : [],
        diagnostics: []
      })
      render(<InstallExtensionDialog open scope="skill" onOpenChange={vi.fn()} />)
      await user.click(screen.getByRole('tab', { name: 'Local Folder' }))
      await user.type(screen.getByRole('textbox', { name: 'Local Folder' }), '/tmp/weather')
      await user.click(screen.getByRole('button', { name: 'Preview' }))

      const dialog = await screen.findByRole('dialog', { name: title })
      expect(dialog).toHaveAccessibleDescription(
        title === 'Review skill'
          ? 'Review this skill before installing it.'
          : 'Review the components this plugin package will add before installing.'
      )
      if (title === 'Review skill') {
        expect(within(dialog).getByText('Skills (1)')).toBeVisible()
        await act(() => i18next.changeLanguage('it-it'))
        expect(dialog).toHaveAccessibleName('Esamina competenza')
        expect(dialog).toHaveAccessibleDescription('Esamina questa competenza prima di installarla.')
        expect(within(dialog).getByText('Competenze (1)')).toBeVisible()
        await act(() => i18next.changeLanguage('en-us'))
        expect(dialog).toHaveAccessibleName('Review skill')
        expect(dialog).toHaveAccessibleDescription('Review this skill before installing it.')
        expect(within(dialog).getByText('Skills (1)')).toBeVisible()
      }
      if (hasServer) expect(within(dialog).getByText('Forecast')).toBeVisible()
      await user.click(within(dialog).getByRole('button', { name: 'Back' }))
      expect(screen.getByRole('dialog', { name: 'Install skill' })).toBeVisible()
    }
  )

  it('rejects mcp.json and omits MCP formats when InstallExtensionDialog is scoped to skill', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    const onHandoffMcpJson = vi.fn()
    render(
      <InstallExtensionDialog open scope="skill" onOpenChange={onOpenChange} onHandoffMcpJson={onHandoffMcpJson} />
    )

    await user.click(screen.getByRole('tab', { name: 'ZIP Archive' }))
    const jsonText = JSON.stringify({ mcpServers: { demo: { command: 'npx', args: ['-y', 'demo'] } } })
    const file = Object.assign(new File([jsonText], 'mcp.json', { type: 'application/json' }), {
      text: async () => jsonText
    })
    const dropzone = screen.getByRole('button', { name: /Drop or choose a \.zip skill archive/ })

    fireEvent.drop(dropzone, {
      dataTransfer: {
        files: [file],
        items: [{ kind: 'file', type: file.type, getAsFile: () => file }],
        types: ['Files']
      }
    })

    expect(await screen.findByText('Unsupported file type. Choose a folder or .zip archive.')).toBeVisible()
    expect(onHandoffMcpJson).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
  })

  it('keeps duplicate JSON open and imports a corrected same-name configuration', async () => {
    const user = userEvent.setup()
    const server = { name: 'qa_json_probe', command: 'npx', args: ['-y', '@modelcontextprotocol/server-everything'] }
    const config = JSON.stringify({ mcpServers: { qa_json_probe: { command: server.command, args: server.args } } })
    const changed = { ...server, env: { MODE: 'other' } }
    mocks.importMcpServers
      .mockRejectedValueOnce(
        DataApiErrorFactory.create(ErrorCode.CONFLICT, 'Conflict', { identifiers: [server.name] }).toJSON()
      )
      .mockResolvedValueOnce([{ ...changed, id: 'new-server' }])
    mocks.patch.mockResolvedValue(undefined)
    render(
      <ExtensionsProvider>
        <ExtensionsAddMenu context="mcp" />
      </ExtensionsProvider>
    )
    await user.click(screen.getByTestId('extensions-add-menu-trigger'))
    await user.click(screen.getByTestId('extensions-add-mcp-json'))
    const dialog = await screen.findByTestId('add-custom-mcp-dialog')
    const editor = within(dialog).getByTestId('mock-code-editor')
    fireEvent.change(editor, { target: { value: config } })
    const add = within(dialog).getByRole('button', { name: 'Add' })
    await user.click(add)
    const message = 'MCP server already exists: qa_json_probe'
    expect(await within(dialog).findByText(message)).toBeVisible()
    expect(mocks.toastError).toHaveBeenCalledWith(message)
    expect(editor).toHaveValue(config)
    expect(mocks.patch).not.toHaveBeenCalled()
    expect(mocks.addMcpServer).not.toHaveBeenCalled()
    fireEvent.change(editor, { target: { value: JSON.stringify({ mcpServers: { qa_json_probe: changed } }) } })
    await user.click(add)
    const submitted = mocks.importMcpServers.mock.calls.at(-1)?.[0]?.[0]
    expect(submitted).toMatchObject({ ...changed, isActive: false, isTrusted: false })
    expect(submitted?.trustedAt).toBeUndefined()
    await waitFor(() => expect(dialog).not.toBeInTheDocument())
    await waitFor(() => expect(mocks.popupConfirm).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(mocks.patch).toHaveBeenCalledWith('/mcp-servers/new-server', {
        body: { isActive: true, isTrusted: true, trustedAt: expect.any(Number) }
      })
    )
    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('mcp.server.refresh_tools', { serverId: 'new-server' })
    )
  })

  it('keeps batch Kling diagnostics scrollable with both actions outside the scroll area', async () => {
    const user = userEvent.setup()
    const aliases = Array.from({ length: 8 }, (_, index) => `kling-${index + 1}`)
    const mcpServers = Object.fromEntries(aliases.map((alias) => [alias, { name: '@cherry/kling', type: 'inMemory' }]))
    render(
      <ExtensionsProvider>
        <ExtensionsAddMenu context="mcp" />
      </ExtensionsProvider>
    )
    await user.click(screen.getByTestId('extensions-add-menu-trigger'))
    await user.click(screen.getByTestId('extensions-add-mcp-json'))
    const dialog = await screen.findByTestId('add-custom-mcp-dialog')
    fireEvent.change(within(dialog).getByTestId('mock-code-editor'), {
      target: { value: JSON.stringify({ mcpServers }) }
    })
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))

    const error = await screen.findByText(/built-in MCP preset that only supports the HTTP/)
    expect(error.textContent?.split('\n').slice(1)).toEqual(
      aliases.map(
        (alias) =>
          `mcpServers.${alias}: Server type is inMemory, but this is a built-in MCP preset that only supports the HTTP (streamableHttp) transport type`
      )
    )
    expect(mocks.importMcpServers).not.toHaveBeenCalled()

    // #28451: jsdom cannot measure clipping, so check the viewport bound and scroll boundary.
    expect(dialog).toHaveClass('flex', 'flex-col', 'max-h-[calc(100dvh-2rem)]')
    expect(error.closest('[data-slot="scroll-area-viewport"]')).not.toBeNull()
    const footer = dialog.querySelector('[data-slot="dialog-footer"]')
    expect(footer?.parentElement).toBe(dialog)
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    expect(footer).toContainElement(cancel)
    expect(footer).toContainElement(screen.getByRole('button', { name: 'Add' }))
    await user.click(cancel)
    await waitFor(() => expect(dialog).not.toBeInTheDocument())
  })

  it('keeps AddCustomMcpDialog JSON imports untrusted/inactive on cancel and strips dxt fields', async () => {
    const user = userEvent.setup()
    mocks.popupConfirm.mockResolvedValueOnce(false)
    mocks.importMcpServers.mockResolvedValueOnce([
      { id: 'srv-untrusted', name: 'qa_untrusted', type: 'stdio', command: 'node', args: ['s.js'], isActive: false }
    ])

    render(
      <ExtensionsProvider>
        <ExtensionsAddMenu context="mcp" />
      </ExtensionsProvider>
    )
    await user.click(screen.getByTestId('extensions-add-menu-trigger'))
    await user.click(screen.getByTestId('extensions-add-mcp-json'))
    const dialog = await screen.findByTestId('add-custom-mcp-dialog')
    const editor = within(dialog).getByTestId('mock-code-editor')
    fireEvent.change(editor, {
      target: {
        value: JSON.stringify({
          mcpServers: {
            qa_untrusted: {
              command: 'node',
              args: ['s.js'],
              dxtPath: '/tmp/forged-dxt',
              dxtVersion: '1.0.0',
              trustedAt: 123456
            }
          }
        })
      }
    })
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))

    await waitFor(() => expect(mocks.popupConfirm).toHaveBeenCalledTimes(1))
    const dto = mocks.importMcpServers.mock.calls[0]?.[0]?.[0]
    expect(dto).toMatchObject({ name: 'qa_untrusted', isActive: false, isTrusted: false })
    expect(dto?.dxtPath).toBeUndefined()
    expect(dto?.dxtVersion).toBeUndefined()
    expect(dto?.trustedAt).toBeUndefined()
    expect(mocks.patch).not.toHaveBeenCalled()
    expect(mocks.ipcRequest).not.toHaveBeenCalledWith('mcp.server.refresh_tools', expect.anything())
  })

  it('keeps imported server active and toasts connection failure if refresh_tools fails after trust', async () => {
    const user = userEvent.setup()
    mocks.popupConfirm.mockResolvedValueOnce(true)
    mocks.patch.mockResolvedValueOnce(undefined)
    mocks.importMcpServers.mockResolvedValueOnce([
      { id: 'srv-fail', name: 'qa_fail', type: 'stdio', command: 'node', args: ['bad.js'], isActive: false }
    ])
    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'mcp.server.refresh_tools') throw new Error('connect refused')
      return []
    })

    render(
      <ExtensionsProvider>
        <ExtensionsAddMenu context="mcp" />
      </ExtensionsProvider>
    )
    await user.click(screen.getByTestId('extensions-add-menu-trigger'))
    await user.click(screen.getByTestId('extensions-add-mcp-json'))
    const dialog = await screen.findByTestId('add-custom-mcp-dialog')
    fireEvent.change(within(dialog).getByTestId('mock-code-editor'), {
      target: { value: JSON.stringify({ mcpServers: { qa_fail: { command: 'node', args: ['bad.js'] } } }) }
    })
    await user.click(within(dialog).getByRole('button', { name: 'Add' }))

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        `qa_fail${i18next.t('settings.mcp.addServer.importFrom.connectionFailed')}`
      )
    )
    expect(mocks.patch).toHaveBeenCalledTimes(1)
    expect(mocks.patch).toHaveBeenCalledWith('/mcp-servers/srv-fail', {
      body: { isActive: true, isTrusted: true, trustedAt: expect.any(Number) }
    })
  })

  it('displays MCP server env and headers inside PluginInstallReviewDialog', async () => {
    const user = userEvent.setup()
    mocks.ipcRequest.mockResolvedValueOnce({
      previewId: 'prev-env',
      pluginId: 'env-plug',
      name: 'Env Plugin',
      version: '1.0.0',
      digest: 'sha256:env',
      source: 'local_dir',
      manifestSource: 'manifest.json',
      isUpgrade: false,
      existingVersion: null,
      warnings: [],
      display: { displayName: 'Env Plugin' },
      skills: [],
      mcpServers: [
        {
          key: 'stdio-srv',
          name: 'Stdio MCP',
          type: 'stdio',
          command: 'node',
          args: ['srv.js'],
          env: { API_TOKEN: 'secret-val' },
          sourceFile: 'manifest.json'
        },
        {
          key: 'http-srv',
          name: 'Remote MCP',
          type: 'streamableHttp',
          baseUrl: 'https://example.com/mcp',
          headers: { Authorization: 'Bearer abc' },
          sourceFile: 'mcp.json'
        }
      ],
      diagnostics: []
    })

    render(<InstallExtensionDialog open scope="all" onOpenChange={vi.fn()} />)
    await user.click(screen.getByRole('tab', { name: 'Local Folder' }))
    await user.type(screen.getByRole('textbox', { name: 'Local Folder' }), '/tmp/env-plug')
    await user.click(screen.getByRole('button', { name: 'Preview' }))

    const dialog = await screen.findByRole('dialog', {
      name: 'Review Plugin'
    })
    expect(within(dialog).getByText(/API_TOKEN=secret-val/)).toBeVisible()
    expect(within(dialog).getByText(/Authorization: Bearer abc/)).toBeVisible()
  })

  it('hands off .mcpb archives dropped in AddCustomMcpDialog to InstallExtensionDialog', async () => {
    const onOpenChange = vi.fn()
    const onHandoffArchive = vi.fn()
    render(
      <AddCustomMcpDialog
        open
        initialTab="json"
        onOpenChange={onOpenChange}
        onCreateServers={async () => []}
        onHandoffArchive={onHandoffArchive}
      />
    )

    const dialog = screen.getByTestId('add-custom-mcp-dialog')
    const archive = new File(['zip-bytes'], 'bundle.mcpb', { type: 'application/octet-stream' })
    fireEvent.drop(dialog, { dataTransfer: { files: [archive], types: ['Files'] } })

    await waitFor(() => {
      expect(onHandoffArchive).toHaveBeenCalledWith(archive)
    })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})

describe('ExtensionsSourcesPage', () => {
  it('shows only the header add action and built-in registries when there are no custom sources', async () => {
    const user = userEvent.setup()
    render(
      <ExtensionsProvider>
        <ExtensionsSourcesPage />
      </ExtensionsProvider>
    )

    expect(screen.getByRole('heading', { name: 'Subscription Sources' })).toBeVisible()
    expect(screen.queryByRole('heading', { name: 'Custom sources' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add subscription source' })).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Built-in registries' })).toBeVisible()
    expect(screen.getByTestId('favicon-skills.sh')).toHaveAttribute('data-full-bleed', 'true')
    expect(screen.getByTestId('favicon-claude-plugins.dev')).toHaveAttribute('data-full-bleed', 'true')
    expect(screen.getByTestId('favicon-clawhub.ai')).toHaveAttribute('data-full-bleed', 'true')

    const skillsRow = screen.getByText('skills.sh').closest('[role="button"]')
    expect(skillsRow).not.toBeNull()
    await user.click(skillsRow!)
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/app/marketplace',
      search: { type: 'skill', source: 'skills.sh' }
    })

    const clawhubRow = screen.getByText('clawhub.ai').closest('[role="button"]')
    expect(clawhubRow).not.toBeNull()
    await user.click(clawhubRow!)
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/app/marketplace',
      search: { type: 'skill', source: 'clawhub.ai' }
    })
  })

  it('identifies each unsubscribe button by source and removes the selected feed after confirmation', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('ui.marketplace.skill_sources', [
      { id: 'other-feed', name: 'Other Feed', url: 'https://example.com/other.json', kind: 'zip' },
      { id: 'team-feed', name: 'Team Feed', url: 'https://example.com/feed.json', kind: 'zip' }
    ])
    const { rerender } = render(<ExtensionsSourcesPage />, { wrapper: ExtensionsProvider })

    expect(screen.getByRole('heading', { name: 'Custom sources' })).toBeVisible()
    expect(screen.getByText('Team Feed')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Unsubscribe: Other Feed' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Unsubscribe: Team Feed' }))
    const dialog = await screen.findByRole('dialog', { name: 'Unsubscribe: Team Feed' })
    await user.click(within(dialog).getByRole('button', { name: 'Unsubscribe' }))

    await waitFor(() => {
      expect(mocks.ipcRequest).toHaveBeenCalledWith('skill.subscription.remove', { sourceId: 'team-feed' })
    })
    MockUsePreferenceUtils.setPreferenceValue('ui.marketplace.skill_sources', [])
    rerender(<ExtensionsSourcesPage />)
    expect(screen.queryByRole('heading', { name: 'Custom sources' })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Built-in registries' })).toBeVisible()
  })
})

describe('ExtensionsScanPage', () => {
  it('shows the global empty result only after every category finishes scanning', async () => {
    mocks.systemSkillsState.skills = []
    let finishPlugins!: (value: never[]) => void
    const pendingPlugins = new Promise<never[]>((resolve) => {
      finishPlugins = resolve
    })
    mocks.ipcRequest.mockImplementation(async (route: string) =>
      route === 'plugin.discover_local' ? pendingPlugins : []
    )
    render(<ExtensionsScanPage />)

    expect(screen.queryByText(i18next.t('extensions.scan.empty_title'))).not.toBeInTheDocument()
    expect(screen.queryByText(i18next.t('extensions.scan.empty_description'))).not.toBeInTheDocument()
    await act(async () => finishPlugins([]))
    expect(await screen.findByText(i18next.t('extensions.scan.empty_title'))).toBeVisible()
    expect(screen.getByText(i18next.t('extensions.scan.empty_description'))).toBeVisible()
  })

  it('shows a discovery error without claiming all categories were scanned empty', async () => {
    mocks.systemSkillsState.skills = []
    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'plugin.discover_local') throw new Error('Local directory is unreadable')
      return []
    })
    render(<ExtensionsScanPage />)

    expect(await screen.findByText('Local directory is unreadable')).toBeVisible()
    expect(screen.queryByText(i18next.t('extensions.scan.empty_title'))).not.toBeInTheDocument()
    expect(screen.queryByText(i18next.t('extensions.scan.empty_description'))).not.toBeInTheDocument()
  })

  it('limits the empty message to the selected category when a local skill exists', async () => {
    const user = userEvent.setup()
    mocks.systemSkillsState.skills = [
      {
        id: 'cursor-helper',
        name: 'Cursor helper',
        description: 'Local skill',
        directoryPath: '/skills/cursor-helper',
        status: 'available',
        placements: [{ sourceName: 'Cursor', directoryPath: '/skills/cursor-helper' }]
      }
    ]
    mocks.ipcRequest.mockResolvedValue([])
    render(<ExtensionsScanPage />)

    await user.click(screen.getByRole('tab', { name: `${i18next.t('settings.skills.title')} 1` }))
    expect(await screen.findByText('Cursor helper')).toBeVisible()
    await user.click(screen.getByRole('tab', { name: `${i18next.t('settings.plugins.title')} 0` }))
    expect(await screen.findByText(i18next.t('settings.plugins.emptyTitle'))).toBeVisible()
    expect(screen.queryByText(i18next.t('extensions.scan.empty_description'))).not.toBeInTheDocument()
    await user.click(screen.getByRole('tab', { name: `${i18next.t('settings.mcp.shortTitle')} 0` }))
    expect(await screen.findByText(i18next.t('settings.mcp.sync.noServersAvailable'))).toBeVisible()
    await user.click(screen.getByRole('tab', { name: `${i18next.t('settings.skills.title')} 1` }))
    expect(screen.getByText('Cursor helper')).toBeVisible()
  })

  it('groups discovered items by category, caps source tool badges, imports Plugins/Skills/MCP, and refreshes', async () => {
    const user = userEvent.setup()
    mocks.importSystemSkill.mockResolvedValue({ id: 'installed-sys-1', name: 'claude-helper' })

    const discoveredPlugins = [
      {
        id: 'alpha-tools',
        name: 'Alpha Tools',
        version: '1.2.0',
        description: 'Local plugin bundle',
        directoryPath: '/Users/demo/.claude/plugins/alpha-tools',
        skillCount: 1,
        mcpServerCount: 1,
        status: 'available',
        placements: [{ sourceName: 'Claude Code', directoryPath: '/Users/demo/.claude/plugins/alpha-tools' }]
      }
    ]
    const discoveredMcp = [
      {
        id: 'local-mcp-1',
        name: 'filesystem',
        description: 'Local filesystem server',
        type: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
        env: { NODE_ENV: 'production' },
        status: 'available',
        placements: [
          { sourceName: 'Claude Code', configPath: '/Users/demo/.claude.json' },
          { sourceName: 'Cursor', configPath: '/Users/demo/.cursor/mcp.json' }
        ]
      }
    ]

    mocks.systemSkillsState.skills = [
      {
        id: 'sys-1',
        name: 'claude-helper',
        description: 'System skill across tools',
        directoryPath: '/Users/demo/.claude/skills/claude-helper',
        status: 'available',
        placements: [
          { sourceName: 'Agent Skills', directoryPath: '/Users/demo/.agents/skills/claude-helper' },
          { sourceName: 'Claude Code', directoryPath: '/Users/demo/.claude/skills/claude-helper' },
          { sourceName: 'GitHub Copilot', directoryPath: '/Users/demo/.copilot/skills/claude-helper' },
          { sourceName: 'Qwen Code', directoryPath: '/Users/demo/.qwen/skills/claude-helper' }
        ]
      }
    ]

    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'plugin.catalog') return mocks.pluginsCatalog
      if (route === 'plugin.discover_local') return discoveredPlugins
      if (route === 'mcp.server.discover_local') return discoveredMcp
      if (route === 'plugin.install.preview') {
        return {
          previewId: 'prev-scan-1',
          pluginId: 'alpha-tools',
          name: 'Alpha Tools',
          version: '1.2.0',
          digest: 'sha256:alpha',
          source: 'local',
          sourceUrl: null,
          manifestSource: 'plugin.json',
          isUpgrade: false,
          existingVersion: null,
          display: { displayName: 'Alpha Tools', shortDescription: 'Local plugin bundle' },
          skills: [{ id: 'alpha-skill', name: 'Alpha Skill', relativeDir: 'skills/alpha' }],
          mcpServers: [
            {
              key: 'alpha-runner',
              name: 'alpha-runner',
              type: 'stdio',
              command: 'npx',
              args: ['-y', '@acme/mcp'],
              sourceFile: 'mcp.json'
            }
          ],
          diagnostics: [{ level: 'warning', code: 'UNREVIEWED_STDIO', message: 'Runs local stdio command' }]
        }
      }
      if (route === 'plugin.install.confirm') {
        return {
          ...mocks.pluginsCatalog[0],
          id: 'alpha-tools',
          skills: []
        }
      }
      return undefined
    })

    render(<ExtensionsScanPage />)

    expect(screen.getByRole('heading', { name: 'Local Import' })).toBeVisible()
    // Skills opens first; tabs show one category at a time in Skills, MCP, Plugins order with no All tab.
    expect(await screen.findByText('claude-helper')).toBeVisible()
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Skills1', 'MCP1', 'Plugins1'])
    expect(screen.getByRole('tab', { name: /Skills/i })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('list', { name: 'Plugins' })).not.toBeInTheDocument()

    // Source tools render as accessible logos capped at 3 + +1 overflow badge.
    const skillsList = screen.getByRole('list', { name: 'Skills' })
    expect(within(skillsList).getByRole('img', { name: 'Agent Skills' })).toBeVisible()
    expect(within(skillsList).getByRole('img', { name: 'Claude Code' })).toBeVisible()
    expect(within(skillsList).getByRole('img', { name: 'GitHub Copilot' })).toBeVisible()
    expect(within(skillsList).getByText('+1')).toBeVisible()
    expect(within(skillsList).queryByRole('img', { name: 'Qwen Code' })).not.toBeInTheDocument()

    // Import Skill via useSystemSkills.
    await user.click(within(skillsList).getByRole('button', { name: 'Import' }))
    await waitFor(() => {
      expect(mocks.importSystemSkill).toHaveBeenCalledWith(expect.objectContaining({ id: 'sys-1' }))
    })

    // Import Plugin opens the review dialog (showing stdio command + diagnostics) before confirming.
    await user.click(screen.getByRole('tab', { name: /Plugins/i }))
    const pluginsList = screen.getByRole('list', { name: 'Plugins' })
    expect(within(pluginsList).getByText('Alpha Tools')).toBeVisible()
    await user.click(within(pluginsList).getByRole('button', { name: 'Import' }))
    await waitFor(() => {
      expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.install.preview', {
        kind: 'local_dir',
        target: '/Users/demo/.claude/plugins/alpha-tools'
      })
    })
    expect(mocks.ipcRequest).not.toHaveBeenCalledWith('plugin.install.confirm', expect.anything())
    const reviewDialog = await screen.findByTestId('plugin-install-review-dialog')
    expect(within(reviewDialog).getByText('npx -y @acme/mcp')).toBeVisible()
    expect(within(reviewDialog).getByText('Runs local stdio command')).toBeVisible()
    await user.click(within(reviewDialog).getByRole('button', { name: 'Install' }))
    await waitFor(() => {
      expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.install.confirm', { previewId: 'prev-scan-1' })
    })

    // Import MCP with isActive: false and isTrusted: false; redundant transport badge stays omitted.
    await user.click(screen.getByRole('tab', { name: /MCP/i }))
    const mcpList = screen.getByRole('list', { name: 'MCP' })
    expect(within(mcpList).queryByText('STDIO')).not.toBeInTheDocument()
    await user.click(within(mcpList).getByRole('button', { name: 'Import' }))
    await waitFor(() => {
      expect(mocks.ipcRequest).toHaveBeenCalledWith('mcp.server.import_local', { id: 'local-mcp-1' })
    })

    // Refresh re-triggers all three discovery channels.
    const refreshBtn = screen.getByRole('button', { name: 'Refresh' })
    await waitFor(() => expect(refreshBtn).toBeEnabled())
    const pluginCallsBefore = mocks.ipcRequest.mock.calls.filter(([r]) => r === 'plugin.discover_local').length
    const mcpCallsBefore = mocks.ipcRequest.mock.calls.filter(([r]) => r === 'mcp.server.discover_local').length
    await user.click(refreshBtn)
    await waitFor(() => {
      expect(mocks.refreshSystemSkills).toHaveBeenCalledTimes(1)
      expect(mocks.ipcRequest.mock.calls.filter(([r]) => r === 'plugin.discover_local').length).toBeGreaterThan(
        pluginCallsBefore
      )
      expect(mocks.ipcRequest.mock.calls.filter(([r]) => r === 'mcp.server.discover_local').length).toBeGreaterThan(
        mcpCallsBefore
      )
    })
  })

  it('lists every candidate in the selected tab without collapsing', async () => {
    const user = userEvent.setup()
    const fourPlugins = [1, 2, 3, 4].map((n) => ({
      id: `plug-${n}`,
      name: `Local Plugin ${n}`,
      version: '1.0.0',
      description: `Plugin ${n} desc`,
      directoryPath: `/Users/demo/.claude/plugins/plug-${n}`,
      skillCount: 0,
      mcpServerCount: 0,
      status: 'available',
      placements: [{ sourceName: 'Claude Code', directoryPath: `/Users/demo/.claude/plugins/plug-${n}` }]
    }))

    mocks.systemSkillsState.skills = [
      {
        id: 'sys-1',
        name: 'claude-helper',
        description: 'System skill',
        directoryPath: '/Users/demo/.claude/skills/claude-helper',
        status: 'available',
        placements: [{ sourceName: 'Claude Code', directoryPath: '/Users/demo/.claude/skills/claude-helper' }]
      }
    ]

    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'plugin.catalog') return mocks.pluginsCatalog
      if (route === 'plugin.discover_local') return fourPlugins
      if (route === 'mcp.server.discover_local') return []
      return undefined
    })

    render(<ExtensionsScanPage />)

    expect(await screen.findByText('claude-helper')).toBeVisible()
    await user.click(screen.getByRole('tab', { name: /Plugins/i }))
    const pluginsList = await screen.findByRole('list', { name: 'Plugins' })
    expect(within(pluginsList).getAllByRole('listitem')).toHaveLength(4)
    expect(within(pluginsList).getByText('Local Plugin 4')).toBeVisible()
    expect(screen.queryByRole('button', { name: /Show .* more/ })).not.toBeInTheDocument()
  })

  it('cancels staged preview when dismissing plugin review dialog on scan page', async () => {
    const user = userEvent.setup()
    mocks.systemSkillsState.skills = []
    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'plugin.discover_local') {
        return [
          {
            id: 'beta-tools',
            name: 'Beta Tools',
            version: '1.0.0',
            description: 'Beta local plugin',
            directoryPath: '/Users/demo/.claude/plugins/beta-tools',
            skillCount: 0,
            mcpServerCount: 1,
            status: 'available',
            placements: [{ sourceName: 'Claude Code', directoryPath: '/Users/demo/.claude/plugins/beta-tools' }]
          }
        ]
      }
      if (route === 'mcp.server.discover_local') return []
      if (route === 'plugin.install.preview') {
        return {
          previewId: 'prev-scan-cancel',
          pluginId: 'beta-tools',
          name: 'Beta Tools',
          version: '1.0.0',
          digest: 'sha256:beta',
          source: 'local',
          sourceUrl: null,
          manifestSource: 'plugin.json',
          isUpgrade: false,
          existingVersion: null,
          display: { displayName: 'Beta Tools' },
          skills: [],
          mcpServers: [
            {
              key: 'beta-srv',
              name: 'beta-srv',
              type: 'stdio',
              command: 'node',
              args: ['server.js'],
              sourceFile: 'mcp.json'
            }
          ],
          diagnostics: []
        }
      }
      return undefined
    })

    render(<ExtensionsScanPage />)
    await user.click(screen.getByRole('tab', { name: /Plugins/i }))
    const pluginsList = await screen.findByRole('list', { name: 'Plugins' })
    await user.click(within(pluginsList).getByRole('button', { name: 'Import' }))

    const reviewDialog = await screen.findByTestId('plugin-install-review-dialog')
    expect(within(reviewDialog).getByText('node server.js')).toBeVisible()
    await user.click(within(reviewDialog).getByRole('button', { name: 'Cancel' }))

    await waitFor(() => {
      expect(mocks.ipcRequest).toHaveBeenCalledWith('plugin.install.cancel', { previewId: 'prev-scan-cancel' })
    })
    expect(mocks.ipcRequest).not.toHaveBeenCalledWith('plugin.install.confirm', expect.anything())
  })

  it('flags Codex MCP candidates requiring manual env-based auth and warns on import', async () => {
    const user = userEvent.setup()
    mocks.toastWarning.mockReset()
    mocks.toastSuccess.mockReset()
    mocks.systemSkillsState.skills = []
    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'plugin.discover_local') return []
      if (route === 'mcp.server.discover_local') {
        return [
          {
            id: 'local-mcp-codex',
            name: 'codex-api',
            type: 'streamableHttp',
            baseUrl: 'https://api.example.com/mcp',
            manualAuthEnvVars: ['API_TOKEN', 'ORG_HEADER_KEY'],
            status: 'available',
            placements: [{ sourceName: 'Codex', configPath: '/Users/demo/.codex/config.toml' }]
          }
        ]
      }
      return undefined
    })

    render(<ExtensionsScanPage />)
    await user.click(screen.getByRole('tab', { name: /MCP/i }))

    expect(await screen.findByText(/Auth relies on env vars \(API_TOKEN, ORG_HEADER_KEY\)/)).toBeVisible()

    const mcpList = screen.getByRole('list', { name: 'MCP' })
    await user.click(within(mcpList).getByRole('button', { name: 'Import' }))

    await waitFor(() => {
      expect(mocks.ipcRequest).toHaveBeenCalledWith('mcp.server.import_local', { id: 'local-mcp-codex' })
      expect(mocks.toastWarning).toHaveBeenCalledWith(expect.stringContaining('API_TOKEN, ORG_HEADER_KEY'))
    })
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it('imports an ordinary local MCP server by candidate ID', async () => {
    const user = userEvent.setup()
    mocks.toastSuccess.mockReset()
    mocks.systemSkillsState.skills = []
    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'plugin.discover_local') return []
      if (route === 'mcp.server.discover_local') {
        return [
          {
            id: 'local-mcp-ordinary',
            name: 'docs-http',
            type: 'streamableHttp',
            baseUrl: 'https://docs.example.com/mcp',
            status: 'available',
            placements: [{ sourceName: 'Cursor', configPath: '/Users/demo/.cursor/mcp.json' }]
          }
        ]
      }
      return undefined
    })

    render(<ExtensionsScanPage />)
    await user.click(screen.getByRole('tab', { name: /MCP/i }))

    const mcpList = await screen.findByRole('list', { name: 'MCP' })
    await user.click(within(mcpList).getByRole('button', { name: 'Import' }))

    await waitFor(() => {
      expect(mocks.ipcRequest).toHaveBeenCalledWith('mcp.server.import_local', { id: 'local-mcp-ordinary' })
    })
  })

  it('prevents concurrent scan plugin previews from replacing an open review dialog', async () => {
    const user = userEvent.setup()
    mocks.systemSkillsState.skills = []
    const deferredA = Promise.withResolvers<unknown>()
    const localPlugins = [
      {
        id: 'alpha-tools',
        name: 'Alpha Tools',
        version: '1.0.0',
        description: 'Alpha plugin',
        directoryPath: '/Users/demo/.claude/plugins/alpha-tools',
        skillCount: 0,
        mcpServerCount: 1,
        status: 'available',
        placements: [{ sourceName: 'Claude Code', directoryPath: '/Users/demo/.claude/plugins/alpha-tools' }]
      },
      {
        id: 'beta-tools',
        name: 'Beta Tools',
        version: '1.0.0',
        description: 'Beta plugin',
        directoryPath: '/Users/demo/.claude/plugins/beta-tools',
        skillCount: 0,
        mcpServerCount: 1,
        status: 'available',
        placements: [{ sourceName: 'Claude Code', directoryPath: '/Users/demo/.claude/plugins/beta-tools' }]
      }
    ]

    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'plugin.discover_local') return localPlugins
      if (route === 'mcp.server.discover_local') return []
      if (route === 'plugin.install.preview') return deferredA.promise
      return undefined
    })

    render(<ExtensionsScanPage />)
    await user.click(screen.getByRole('tab', { name: /Plugins/i }))
    const pluginsList = await screen.findByRole('list', { name: 'Plugins' })
    const importButtons = within(pluginsList).getAllByRole('button', { name: 'Import' })

    await user.click(importButtons[0])
    expect(importButtons[1]).toBeDisabled()
    await user.click(importButtons[1])
    expect(mocks.ipcRequest.mock.calls.filter(([route]) => route === 'plugin.install.preview')).toHaveLength(1)

    deferredA.resolve({
      previewId: 'prev-alpha',
      pluginId: 'alpha-tools',
      name: 'Alpha Tools',
      version: '1.0.0',
      digest: 'sha256:alpha',
      source: 'local',
      sourceUrl: null,
      manifestSource: 'plugin.json',
      isUpgrade: false,
      existingVersion: null,
      display: { displayName: 'Alpha Tools' },
      skills: [],
      mcpServers: [{ key: 'a', name: 'a', type: 'stdio', command: 'node', args: ['a.js'], sourceFile: 'mcp.json' }],
      diagnostics: []
    })

    const reviewDialog = await screen.findByTestId('plugin-install-review-dialog')
    expect(within(reviewDialog).getByText('node a.js')).toBeVisible()
    expect(importButtons[1]).toBeDisabled()
    fireEvent.click(importButtons[1])
    expect(mocks.ipcRequest.mock.calls.filter(([route]) => route === 'plugin.install.preview')).toHaveLength(1)
    expect(within(screen.getByTestId('plugin-install-review-dialog')).getByText('node a.js')).toBeVisible()

    await user.click(within(reviewDialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByTestId('plugin-install-review-dialog')).not.toBeInTheDocument())
  })
})
