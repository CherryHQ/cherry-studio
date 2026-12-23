import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps, ReactNode, Ref } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryUiModule from '@cherrystudio/ui'
import type * as AppErrorDetailService from '@renderer/services/AppErrorDetailService'
import type { InstalledSkill } from '@shared/data/types/agent'

const mocks = vi.hoisted(() => ({
  folder: { data: undefined, error: undefined, isLoading: false } as {
    data?: { rootPath: string; access: 'read_only' | 'read_write'; readOnlyReason?: 'builtin' | 'plugin' }
    error?: Error
    isLoading: boolean
  },
  ipcRequest: vi.fn(),
  flushBrowser: vi.fn(),
  openErrorDetail: vi.fn().mockResolvedValue('opened'),
  launchSkill: vi.fn(),
  navigate: vi.fn(),
  query: { data: undefined, error: undefined, isLoading: false } as {
    data?: InstalledSkill
    error?: Error
    isLoading: boolean
  },
  refetch: vi.fn(),
  search: {} as Record<string, unknown>,
  uninstallSkill: vi.fn(),
  setMirrorEnabled: vi.fn(),
  updateGlobalEnabled: vi.fn(),
  extensionsContext: {
    standaloneSkillWrapperIds: new Set(['cherryin-writer-1a2b3c4d'])
  } as {
    pluginsCatalogStatus?: 'loading' | 'ready' | 'error'
    pluginsCatalog?: {
      id: string
      installState: 'installed-enabled' | 'installed-disabled'
      display: { displayName: string }
    }[]
    truePluginIds?: ReadonlySet<string>
    standaloneSkillWrapperIds: ReadonlySet<string>
    localStandaloneSkillWrapperIds?: ReadonlySet<string>
  } | null
}))

vi.mock('@renderer/components/extensions/ExtensionsContext', () => ({
  useOptionalExtensionsContext: () =>
    mocks.extensionsContext
      ? { ...mocks.extensionsContext, pluginsCatalog: mocks.extensionsContext.pluginsCatalog ?? [] }
      : null
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate,
  useSearch: () => mocks.search
}))
vi.mock('swr', () => ({ default: () => mocks.folder }))
vi.mock('@renderer/data/hooks/useDataApi', () => ({
  useDataChange: vi.fn(),
  useQuery: () => ({ ...mocks.query, refetch: mocks.refetch })
}))
vi.mock('@renderer/hooks/resourceCatalog', () => ({
  useSkillMutationsById: () => ({
    isUpdating: false,
    uninstallSkill: mocks.uninstallSkill,
    setMirrorEnabled: mocks.setMirrorEnabled,
    updateGlobalEnabled: mocks.updateGlobalEnabled
  })
}))
vi.mock('@renderer/hooks/useSkillLauncher', () => ({ useSkillLauncher: () => mocks.launchSkill }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: mocks.ipcRequest } }))
vi.mock('@renderer/services/AppErrorDetailService', async (importOriginal) => ({
  ...(await importOriginal<typeof AppErrorDetailService>()),
  appErrorDetailService: { openAppErrorDetail: mocks.openErrorDetail }
}))
vi.mock('@renderer/components/resourceCatalog/catalog/SkillSourceBadge', () => ({
  SkillSourceBadge: ({ source, sourceUrl }: { source: string; sourceUrl?: string | null }) => (
    <span data-source-url={sourceUrl ?? ''} data-testid="source-badge">
      {source}
    </span>
  )
}))
vi.mock('../SkillFileBrowser', async () => {
  const { useImperativeHandle } = await import('react')
  return {
    SkillFileBrowser: function MockSkillFileBrowser({
      rootPath,
      skillId,
      access,
      disabled,
      ref
    }: {
      rootPath: string
      skillId: string
      access: string
      disabled?: boolean
      ref?: Ref<{ flush: () => Promise<void> }>
    }) {
      useImperativeHandle(ref, () => ({ flush: mocks.flushBrowser }))
      return (
        <div
          data-access={access}
          data-disabled={String(Boolean(disabled))}
          data-root-path={rootPath}
          data-skill-id={skillId}
          data-testid="skill-file-browser"
        />
      )
    }
  }
})
vi.mock('@logger', () => ({ loggerService: { withContext: () => ({ error: vi.fn() }) } }))
vi.mock('@renderer/services/toast', () => ({ toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en-US', resolvedLanguage: 'en-US' },
    t: (key: string) =>
      (
        ({
          'settings.skills.externalAgents': 'Available to external agents',
          'settings.skills.externalAgentsDescription':
            'Export this skill to ~/.agents/skills for use by external agents.'
        }) as Record<string, string>
      )[key] ?? key
  })
}))
vi.mock('@cherrystudio/ui', async (importOriginal) => ({
  Alert: (await importOriginal<typeof CherryUiModule>()).Alert,
  Label: (await importOriginal<typeof CherryUiModule>()).Label,
  Badge: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Button: ({ children, ...props }: ComponentProps<'button'> & { size?: string; variant?: string }) => {
    const { size, variant, ...buttonProps } = props
    void size
    void variant
    return (
      <button type={buttonProps.type ?? 'button'} {...buttonProps}>
        {children}
      </button>
    )
  },
  ConfirmDialog: (await importOriginal<typeof CherryUiModule>()).ConfirmDialog,
  DropdownMenu: (await importOriginal<typeof CherryUiModule>()).DropdownMenu,
  DropdownMenuContent: (await importOriginal<typeof CherryUiModule>()).DropdownMenuContent,
  DropdownMenuCheckboxItem: (await importOriginal<typeof CherryUiModule>()).DropdownMenuCheckboxItem,
  DropdownMenuSeparator: (await importOriginal<typeof CherryUiModule>()).DropdownMenuSeparator,
  DropdownMenuItem: (await importOriginal<typeof CherryUiModule>()).DropdownMenuItem,
  DropdownMenuTrigger: (await importOriginal<typeof CherryUiModule>()).DropdownMenuTrigger,
  EmptyState: ({
    actionLabel,
    description,
    detail,
    onAction,
    title
  }: {
    actionLabel?: ReactNode
    description?: ReactNode
    detail?: ReactNode
    onAction?: () => void
    title: ReactNode
  }) => (
    <div>
      <span>{title}</span>
      {description}
      {actionLabel ? (
        <button type="button" onClick={onAction}>
          {actionLabel}
        </button>
      ) : null}
      {detail}
    </div>
  ),
  Skeleton: () => <div data-testid="skeleton" />,
  Tooltip: (await importOriginal<typeof CherryUiModule>()).Tooltip,
  Switch: (await importOriginal<typeof CherryUiModule>()).Switch
}))

import { toast } from '@renderer/services/toast'
import { DataApiErrorFactory } from '@shared/data/api/errors'

import { SkillDetails } from '../SkillDetails'

function createSkill(overrides: Partial<InstalledSkill> = {}): InstalledSkill {
  return {
    id: 'skill-1',
    name: 'Writer',
    description: 'Draft clear prose',
    folderName: 'writer',
    source: 'builtin',
    sourceUrl: null,
    namespace: null,
    author: null,
    version: '1.2.3',
    sourceTags: ['writing'],
    contentHash: 'hash',
    isGlobalEnabled: true,
    mirrorEnabled: true,
    isEnabled: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    ...overrides
  }
}

describe('SkillDetails', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockUsePreferenceUtils.resetMocks()
    mocks.query = { data: createSkill(), error: undefined, isLoading: false }
    mocks.extensionsContext = { standaloneSkillWrapperIds: new Set(['cherryin-writer-1a2b3c4d']) }
    mocks.search = {}
    mocks.folder = {
      data: { rootPath: '/managed/skills/writer', access: 'read_only', readOnlyReason: 'builtin' },
      error: undefined,
      isLoading: false
    }
    mocks.uninstallSkill.mockResolvedValue(undefined)
    mocks.setMirrorEnabled.mockResolvedValue(createSkill({ mirrorEnabled: false }))
    mocks.updateGlobalEnabled.mockResolvedValue(undefined)
    mocks.flushBrowser.mockResolvedValue(undefined)
    mocks.refetch.mockResolvedValue(undefined)
  })

  it('prevents per-skill export changes while the app-wide switch is off', async () => {
    MockUsePreferenceUtils.setPreferenceValue('agent.skills.external_export.enabled', false)
    render(<SkillDetails skillId="skill-1" />)
    await userEvent.setup().click(screen.getByRole('button', { name: 'common.more' }))
    const toggle = screen.getByRole('menuitemcheckbox', { name: 'Available to external agents' })
    expect(toggle).toHaveAttribute('aria-disabled', 'true')
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByText('settings.skills.externalExportOverridden')).toBeInTheDocument()
    fireEvent.click(toggle)
    expect(mocks.setMirrorEnabled).not.toHaveBeenCalled()
  })

  it.each([
    ['loading', 'common.loading'],
    ['error', 'marketplace.catalog_load_failed']
  ] as const)('prevents changes while the parent plugin catalog state is %s', async (pluginsCatalogStatus, reason) => {
    mocks.query.data = createSkill({ source: 'builtin', sourcePluginId: 'files', isGlobalEnabled: false })
    mocks.extensionsContext = { pluginsCatalogStatus, standaloneSkillWrapperIds: new Set() }
    render(<SkillDetails skillId="skill-1" />)
    const toggle = screen.getByRole('switch', { name: 'settings.skills.globalToggle' })
    expect(toggle).toBeDisabled()
    expect(toggle).toHaveAccessibleDescription(reason)
    await userEvent.setup().click(toggle)
    expect(mocks.updateGlobalEnabled).not.toHaveBeenCalled()
  })

  it('locks the global toggle while its parent plugin is disabled without changing the saved skill preference', async () => {
    const user = userEvent.setup()
    mocks.query.data = createSkill({ source: 'builtin', sourcePluginId: 'files', isGlobalEnabled: false })
    const plugin = {
      id: 'files',
      installState: 'installed-disabled' as const,
      display: { displayName: 'Files & Documents' }
    }
    mocks.extensionsContext = {
      pluginsCatalog: [plugin],
      truePluginIds: new Set(['files']),
      standaloneSkillWrapperIds: new Set()
    }
    const view = render(<SkillDetails skillId="skill-1" />)
    const toggle = screen.getByRole('switch', { name: 'settings.skills.globalToggle' })

    expect(toggle).toBeDisabled()
    expect(toggle).toHaveAccessibleDescription(/Files & Documents.*common.disabled.*settings.skills.manageInPlugins/)
    await user.click(toggle)
    expect(mocks.updateGlobalEnabled).not.toHaveBeenCalled()

    mocks.extensionsContext = {
      ...mocks.extensionsContext,
      pluginsCatalog: [{ ...plugin, installState: 'installed-enabled' }]
    }
    view.rerender(<SkillDetails skillId="skill-1" />)
    expect(toggle).toBeEnabled()
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    await user.click(toggle)
    expect(mocks.updateGlobalEnabled).toHaveBeenCalledExactlyOnceWith(true)
  })

  it('renders loading and not-found states without constructing a file browser', () => {
    mocks.query = { data: undefined, error: undefined, isLoading: true }
    const view = render(<SkillDetails skillId="skill-1" />)
    expect(screen.getAllByTestId('skeleton')).toHaveLength(2)

    view.unmount()
    const missing = DataApiErrorFactory.notFound('Skill', 'skill-1')
    mocks.query = { data: undefined, error: missing, isLoading: false }
    render(<SkillDetails skillId="skill-1" />)
    expect(screen.getByText('settings.skills.notFound')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'common.back' })).toBeInTheDocument()
    expect(screen.queryByText(missing.message)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'common.detail' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('skill-file-browser')).not.toBeInTheDocument()
  })

  it('shows load details for a skill record failure and hides the raw cause', () => {
    mocks.query = { data: undefined, error: new Error('database locked'), isLoading: false }
    render(<SkillDetails skillId="skill-1" />)

    expect(screen.getByText('library.skill_detail.load_failed')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'common.detail' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'common.back' })).toBeInTheDocument()
    expect(screen.queryByText('database locked')).not.toBeInTheDocument()
    expect(screen.queryByText('settings.skills.notFound')).not.toBeInTheDocument()
    expect(screen.queryByTestId('skill-file-browser')).not.toBeInTheDocument()
  })

  it('shows file-load details when the skill folder cannot be resolved', () => {
    mocks.folder = { data: undefined, error: new Error('folder missing on disk'), isLoading: false }
    render(<SkillDetails skillId="skill-1" />)

    expect(screen.getByText('library.skill_detail.file_load_failed')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'common.detail' })).toBeInTheDocument()
    expect(screen.queryByText('folder missing on disk')).not.toBeInTheDocument()
    expect(screen.queryByText('library.skill_detail.no_files')).not.toBeInTheDocument()
    expect(screen.queryByTestId('skill-file-browser')).not.toBeInTheDocument()
  })

  it('keeps source and editability in the compact identity without repeating frontmatter tags', () => {
    render(<SkillDetails skillId="skill-1" />)

    expect(screen.getByRole('heading', { name: 'Writer' })).toBeInTheDocument()
    expect(screen.getByText('1.2.3')).toBeInTheDocument()
    expect(screen.getByTestId('source-badge')).toHaveTextContent('builtin')
    expect(screen.getByText('settings.skills.readOnly')).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'settings.skills.globalToggle' })).toBeInTheDocument()
    expect(screen.queryByText('writing')).not.toBeInTheDocument()
    expect(screen.getByTestId('skill-file-browser')).toHaveAttribute('data-root-path', '/managed/skills/writer')
  })

  it('launches, toggles, opens, and removes the current Skill from explicit actions', async () => {
    const user = userEvent.setup()
    const skill = createSkill()
    mocks.query = { data: skill, error: undefined, isLoading: false }
    mocks.ipcRequest.mockResolvedValue(undefined)
    render(<SkillDetails skillId="skill-1" />)

    fireEvent.click(screen.getByRole('button', { name: 'settings.skills.tryNow' }))
    expect(mocks.launchSkill).toHaveBeenCalledExactlyOnceWith(skill)

    await user.click(screen.getByRole('button', { name: 'common.more' }))
    await user.click(screen.getByRole('menuitem', { name: 'library.skill_detail.open_folder' }))
    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledExactlyOnceWith('skill.folder.open', { skillId: 'skill-1' })
    )

    fireEvent.click(screen.getByRole('switch', { name: 'settings.skills.globalToggle' }))
    expect(mocks.updateGlobalEnabled).toHaveBeenCalledExactlyOnceWith(false)

    await user.click(screen.getByRole('button', { name: 'common.more' }))
    await user.click(screen.getByRole('menuitem', { name: /library.action.uninstall/ }))
    const dialog = screen.getByRole('dialog')
    expect(dialog).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'library.action.uninstall' }))
    await waitFor(() => expect(mocks.uninstallSkill).toHaveBeenCalledOnce())
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/app/marketplace/skills', search: { scope: undefined } })
  })

  it('keeps export changes pending until saved, then displays the refreshed preference', async () => {
    MockUsePreferenceUtils.setPreferenceValue('agent.skills.external_export.enabled', true)
    const user = userEvent.setup()
    let complete!: (skill: InstalledSkill) => void
    mocks.setMirrorEnabled.mockReturnValueOnce(
      new Promise<InstalledSkill>((resolve) => {
        complete = resolve
      })
    )
    const view = render(<SkillDetails skillId="skill-1" />)
    expect(screen.getByRole('switch', { name: 'settings.skills.globalToggle' })).toBeChecked()
    expect(screen.queryByRole('menuitemcheckbox')).not.toBeInTheDocument()
    expect(screen.queryByText('Available to external agents')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'common.more' }))
    const toggle = screen.getByRole('menuitemcheckbox', { name: 'Available to external agents' })
    expect(toggle).toHaveAccessibleDescription('Export this skill to ~/.agents/skills for use by external agents.')
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-disabled', 'true')
    expect(toggle).toHaveAttribute('aria-checked', 'true')

    await act(async () => {
      mocks.query.data = createSkill({ mirrorEnabled: false })
      complete(mocks.query.data)
    })
    view.rerender(<SkillDetails skillId="skill-1" />)
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    expect(toggle).not.toHaveAttribute('aria-disabled', 'true')
    expect(mocks.refetch).toHaveBeenCalled()
  })

  it('preserves the export preference after failure and allows retry', async () => {
    MockUsePreferenceUtils.setPreferenceValue('agent.skills.external_export.enabled', true)
    const user = userEvent.setup()
    mocks.setMirrorEnabled.mockRejectedValueOnce(new Error('export conflict'))
    render(<SkillDetails skillId="skill-1" />)
    await user.click(screen.getByRole('button', { name: 'common.more' }))
    const toggle = screen.getByRole('menuitemcheckbox', { name: 'Available to external agents' })
    await user.click(toggle)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('settings.skills.mirrorToggleFailed'))
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    expect(toggle).not.toHaveAttribute('aria-disabled', 'true')
    await user.click(toggle)
    await waitFor(() => expect(mocks.refetch).toHaveBeenCalled())
    expect(toggle).not.toHaveAttribute('aria-disabled', 'true')
  })

  // The confirmation traps focus, so a Details entry that only lives in the global toast is unreachable by keyboard.
  it('keeps a failed uninstall inside its confirmation with keyboard-reachable Details', async () => {
    const failure = new Error('uninstall rejected')
    mocks.uninstallSkill.mockRejectedValueOnce(failure)
    const user = userEvent.setup()
    render(<SkillDetails skillId="skill-1" />)

    await user.click(screen.getByRole('button', { name: 'common.more' }))
    await user.click(screen.getByRole('menuitem', { name: /library.action.uninstall/ }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'library.action.uninstall' }))

    expect(await within(dialog).findByText('common.delete_failed')).toBeVisible()
    const details = within(dialog).getByRole('button', { name: 'common.detail' })
    for (let step = 0; step < 10 && document.activeElement !== details; step++) await user.tab()
    expect(details).toHaveFocus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(mocks.openErrorDetail).toHaveBeenCalledTimes(1))
    expect(mocks.openErrorDetail.mock.calls[0][0].context).toMatchObject({
      message: 'uninstall rejected',
      source: 'skills',
      operation: 'skill.delete',
      recordId: 'skill-1'
    })
    expect(toast.error).not.toHaveBeenCalled()
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(dialog).toBeInTheDocument()
  })

  it('returns to the list from the header', () => {
    render(<SkillDetails skillId="skill-1" />)

    fireEvent.click(screen.getByRole('button', { name: 'common.back' }))
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/app/marketplace/skills', search: { scope: undefined } })
  })

  it('passes the originating tab scope back to the list when leaving the detail', () => {
    mocks.search = { scope: 'builtin' }
    render(<SkillDetails skillId="skill-1" />)

    fireEvent.click(screen.getByRole('button', { name: 'common.back' }))
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/app/marketplace/skills', search: { scope: 'builtin' } })
  })

  it('checks and applies a remote update only after flushing the editor', async () => {
    const user = userEvent.setup()
    mocks.query = {
      data: createSkill({
        source: 'marketplace',
        sourceUrl: 'https://skills.sh/owner/repo/writer',
        contentHash: `directory-sha256:${'a'.repeat(64)}`
      }),
      error: undefined,
      isLoading: false
    }
    mocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'skill.remote.check') {
        return { state: 'available', localChanges: true, remoteVersion: '2.0.0', revision: 'revision-1' }
      }
      if (route === 'skill.remote.apply') return createSkill({ version: '2.0.0' })
      return undefined
    })
    render(<SkillDetails skillId="skill-1" />)

    expect(screen.getByTestId('source-badge')).toHaveAttribute('data-source-url', 'https://skills.sh/owner/repo/writer')
    await user.click(screen.getByRole('button', { name: 'common.more' }))
    await user.click(screen.getByRole('menuitem', { name: 'settings.skills.remote.check' }))
    await waitFor(() => expect(screen.getByText('settings.skills.remote.updateAvailableTitle')).toBeInTheDocument())
    expect(mocks.flushBrowser).toHaveBeenCalledOnce()

    fireEvent.click(screen.getByRole('button', { name: 'settings.skills.remote.update' }))
    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('skill.remote.apply', {
        skillId: 'skill-1',
        revision: 'revision-1',
        overwriteLocalChanges: true
      })
    )
    expect(mocks.flushBrowser).toHaveBeenCalledTimes(2)
  })
  it.each([
    ['check', 'settings.skills.remote.check'],
    ['update', 'settings.skills.remote.update']
  ])('reports an editor flush failure before a remote %s as a masked save failure', async (step) => {
    const user = userEvent.setup()
    mocks.query = {
      data: createSkill({
        source: 'marketplace',
        sourceUrl: 'https://skills.sh/owner/repo/writer',
        contentHash: `directory-sha256:${'a'.repeat(64)}`
      }),
      error: undefined,
      isLoading: false
    }
    mocks.ipcRequest.mockImplementation(async (route: string) =>
      route === 'skill.remote.check'
        ? { state: 'available', localChanges: false, remoteVersion: '2.0.0', revision: 'revision-1' }
        : undefined
    )
    const flushError = new Error("ENOSPC: no space left on device, write '/managed/skills/writer/SKILL.md'")
    if (step === 'check') mocks.flushBrowser.mockRejectedValueOnce(flushError)
    else mocks.flushBrowser.mockResolvedValueOnce(undefined).mockRejectedValueOnce(flushError)
    render(<SkillDetails skillId="skill-1" />)

    await user.click(screen.getByRole('button', { name: 'common.more' }))
    await user.click(screen.getByRole('menuitem', { name: 'settings.skills.remote.check' }))
    if (step === 'update') {
      await user.click(await screen.findByRole('button', { name: 'settings.skills.remote.update' }))
    }

    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce())
    const notice = vi.mocked(toast.error).mock.calls[0][0] as {
      title: string
      data: { errorContext: { operation: string } }
    }
    expect(notice.title).toBe('settings.skills.editor.saveFailed')
    expect(notice.data.errorContext.operation).toBe('skill.files.flush')
    const serialized = JSON.stringify(notice)
    expect(serialized).toContain('<skill>/SKILL.md')
    expect(serialized).not.toContain('/managed/skills/writer')
    expect(mocks.ipcRequest).not.toHaveBeenCalledWith(
      step === 'check' ? 'skill.remote.check' : 'skill.remote.apply',
      expect.anything()
    )
  })

  it.each([
    ['skill-mcv-origin-deadbeef', 'skill-mcv-origin-deadbeef', 'local'],
    ['skill-system-mcv-origin-deadbeef', 'skill-system-mcv-origin-deadbeef', 'local'],
    ['skill-system-large-skill-1a2b3c4d', 'codex', 'system']
  ])('shows the installed origin in details for standalone skill %s', (id, namespace, source) => {
    mocks.query.data = createSkill({ source: 'plugin', sourcePluginId: id, namespace })
    mocks.extensionsContext = {
      standaloneSkillWrapperIds: new Set([id]),
      localStandaloneSkillWrapperIds: new Set([id])
    }
    render(<SkillDetails skillId="skill-1" />)
    expect(screen.getByTestId('source-badge')).toHaveTextContent(source)
  })

  it.each([
    ['mcv-meeting-notes', '/tmp/mcv-meeting-notes.zip'],
    ['mcv-release-notes', 'MCV Release Notes 2026.zip']
  ])('shows a Local badge for the standalone ZIP skill %s', (id, sourceUrl) => {
    mocks.query.data = createSkill({ name: id, source: 'plugin', sourcePluginId: id, sourceUrl, namespace: id })
    mocks.extensionsContext = {
      standaloneSkillWrapperIds: new Set([id]),
      localStandaloneSkillWrapperIds: new Set()
    }

    render(<SkillDetails skillId="skill-1" />)

    expect(screen.getByTestId('source-badge')).toHaveTextContent(/^local$/)
  })

  it('shows plugin ownership for a manifest ZIP skill with a system wrapper ID', async () => {
    const id = 'skill-system-mcv-plugin-deadbeef'
    mocks.query.data = createSkill({
      source: 'plugin',
      sourcePluginId: id,
      sourceUrl: '/tmp/plugin.zip',
      namespace: id
    })
    mocks.extensionsContext = {
      truePluginIds: new Set([id]),
      standaloneSkillWrapperIds: new Set(),
      localStandaloneSkillWrapperIds: new Set()
    }
    render(<SkillDetails skillId="skill-1" />)
    expect(screen.getByTestId('source-badge')).toHaveTextContent(/^plugin$/)
    await userEvent.setup().click(screen.getByRole('button', { name: 'common.more' }))
    expect(screen.getByRole('menuitem', { name: 'settings.skills.manageInPlugins' })).toBeInTheDocument()
  })

  it('distinguishes a local standalone skill from a local plugin with the same ID', () => {
    const id = 'qa-skill-1215'
    mocks.query.data = createSkill({ source: 'plugin', sourcePluginId: id, namespace: id })
    mocks.extensionsContext = {
      standaloneSkillWrapperIds: new Set([id]),
      localStandaloneSkillWrapperIds: new Set([id])
    }
    const { rerender } = render(<SkillDetails skillId="skill-1" />)
    expect(screen.getByTestId('source-badge')).toHaveTextContent('local')

    mocks.extensionsContext = { standaloneSkillWrapperIds: new Set(), localStandaloneSkillWrapperIds: new Set() }
    rerender(<SkillDetails skillId="skill-1" />)
    expect(screen.getByTestId('source-badge')).toHaveTextContent('plugin')
  })

  it('replaces uninstall with Manage in Plugins for plugin-managed skills', async () => {
    const user = userEvent.setup()
    mocks.query = {
      data: createSkill({ source: 'plugin', sourcePluginId: 'acme-tools' }),
      error: undefined,
      isLoading: false
    }
    mocks.folder = {
      data: { rootPath: '/managed/skills/plugin-acme-skill', access: 'read_only', readOnlyReason: 'plugin' },
      error: undefined,
      isLoading: false
    }

    render(<SkillDetails skillId="skill-1" />)
    expect(screen.getByText('settings.skills.readOnly')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'common.more' }))
    expect(screen.queryByRole('menuitem', { name: 'library.action.uninstall' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('menuitem', { name: 'settings.skills.manageInPlugins' }))
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/app/marketplace/plugins/$pluginId',
      params: { pluginId: 'acme-tools' }
    })
  })

  it('hides synthetic 0.0.0 version and treats standalone marketplace wrapper skills as uninstallable Marketplace skills', async () => {
    const user = userEvent.setup()
    mocks.query = {
      data: createSkill({
        version: '0.0.0',
        source: 'plugin',
        sourcePluginId: 'cherryin-writer-1a2b3c4d',
        sourceUrl: 'https://skills.sh/owner/repo/writer'
      }),
      error: undefined,
      isLoading: false
    }
    mocks.folder = {
      data: { rootPath: '/managed/skills/wrapper', access: 'read_only', readOnlyReason: 'plugin' },
      error: undefined,
      isLoading: false
    }

    mocks.extensionsContext = {
      standaloneSkillWrapperIds: new Set(['cherryin-writer-1a2b3c4d'])
    }
    const { rerender } = render(<SkillDetails skillId="skill-1" />)
    expect(screen.queryByText('0.0.0')).not.toBeInTheDocument()
    expect(screen.getByTestId('source-badge')).toHaveTextContent('marketplace')

    await user.click(screen.getByRole('button', { name: 'common.more' }))
    expect(screen.queryByRole('menuitem', { name: 'settings.skills.manageInPlugins' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('menuitem', { name: 'library.action.uninstall' }))
    await user.click(screen.getByRole('button', { name: 'library.action.uninstall' }))
    await waitFor(() => expect(mocks.uninstallSkill).toHaveBeenCalledOnce())

    // Multi-skill expanded wrapper is excluded from standaloneSkillWrapperIds and fails closed.
    mocks.extensionsContext = {
      standaloneSkillWrapperIds: new Set()
    }
    rerender(<SkillDetails skillId="skill-1" />)
    expect(screen.getByTestId('source-badge')).toHaveTextContent('plugin')
    await user.click(screen.getByRole('button', { name: 'common.more' }))
    expect(screen.queryByRole('menuitem', { name: 'library.action.uninstall' })).not.toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'settings.skills.manageInPlugins' })).toBeInTheDocument()
  })
})
