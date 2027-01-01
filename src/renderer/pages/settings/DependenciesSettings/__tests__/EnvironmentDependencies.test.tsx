import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import React from 'react'
import { gt as semverGt } from 'semver'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { appErrorContextService } from '@renderer/services/AppErrorContextService'
import type * as AppErrorDetailService from '@renderer/services/AppErrorDetailService'
import { BABELDOC_MINIMUM_VERSION } from '@shared/data/presets/binaryTools'
import type { BinaryToolInstalledSizes, BinaryToolSnapshot } from '@shared/types/binary'

import EnvironmentDependencies from '../EnvironmentDependencies'

const installSettingsRef = vi.hoisted(() => ({
  value: { githubMirror: '', githubToken: '', npmRegistry: '', pipIndexUrl: '', verifySignatures: true }
}))
const setInstallSettingsMock = vi.hoisted(() => vi.fn())
const usePreferenceMock = vi.hoisted(() => vi.fn())
const snapshotRecords = vi.hoisted(() => ({ value: {} as Record<string, BinaryToolSnapshot> }))
const ipcMocks = vi.hoisted(() => ({
  snapshots: vi.fn(),
  installedSizes: vi.fn(),
  latestVersions: vi.fn(),
  installTool: vi.fn(),
  addCustomTool: vi.fn(),
  removeTool: vi.fn(),
  searchRegistry: vi.fn()
}))
const toastMock = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }))
const openErrorDetail = vi.hoisted(() => vi.fn().mockResolvedValue('opened'))
const ipcEventHandlers = vi.hoisted(() => new Map<string, (payload: unknown) => void>())
const translationMock = vi.hoisted(() => ({
  t: (key: string, options?: { details?: string; dependents?: string }) => {
    const interpolation = options?.details ?? options?.dependents
    return interpolation ? `${key} ${interpolation}` : key
  }
}))

const setSnapshots = (records: Record<string, BinaryToolSnapshot>) => {
  snapshotRecords.value = records
}

const miseSnapshot = (
  name: string,
  tool = name,
  version = '1.0.0',
  custom = true,
  operation?: BinaryToolSnapshot['operation']
): BinaryToolSnapshot => ({
  name,
  ...(custom ? { definition: { name, tool } } : {}),
  availability: { source: 'mise', path: `/mise/${name}`, version },
  application: { status: 'applied', version },
  ...(operation ? { operation } : {})
})

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: (route: string, input?: unknown) => {
      switch (route) {
        case 'binary.get_tool_snapshots':
          return ipcMocks.snapshots(input)
        case 'binary.install_tool':
          return ipcMocks.installTool(input)
        case 'binary.add_custom_tool':
          return ipcMocks.addCustomTool(input)
        case 'binary.remove_tool':
          return ipcMocks.removeTool(input)
        case 'binary.get_tool_installed_sizes':
          return ipcMocks.installedSizes(input)
        case 'binary.get_latest_versions':
          return ipcMocks.latestVersions(input)
        case 'binary.search_registry':
          return ipcMocks.searchRegistry(input)
        default:
          throw new Error(`unexpected route: ${route}`)
      }
    }
  },
  useIpcOn: vi.fn((event: string, handler: (payload: unknown) => void) => {
    ipcEventHandlers.set(event, handler)
  })
}))

vi.mock('@renderer/ipc/useIpcOn', () => ({ useIpcOn: vi.fn() }))
vi.mock('@renderer/services/toast', () => ({ toast: toastMock }))
vi.mock('@renderer/services/AppErrorDetailService', async (importOriginal) => ({
  ...(await importOriginal<typeof AppErrorDetailService>()),
  appErrorDetailService: { openAppErrorDetail: openErrorDetail }
}))
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => translationMock
}))
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }))
vi.mock('@data/hooks/usePreference', () => ({
  usePreference: usePreferenceMock
}))
vi.mock('semver', () => ({
  gt: vi.fn(() => true),
  valid: vi.fn((version: string) => (/^\d+\.\d+\.\d+/.test(version) ? version : null))
}))
vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const { HelpTooltip, PageHeader } = await importOriginal<typeof CherryStudioUi>()
  const passthrough =
    (tag: string) =>
    ({ children, closeOnOverlayClick, ...props }: { children?: React.ReactNode; closeOnOverlayClick?: boolean }) => {
      return React.createElement(tag, props, children)
    }
  const dialog = ({
    open,
    onOpenChange,
    children
  }: {
    open?: boolean
    onOpenChange?: (open: boolean) => void
    children?: React.ReactNode
  }) =>
    open
      ? React.createElement(
          'div',
          { role: 'dialog' },
          React.createElement(
            'button',
            { 'data-testid': 'dialog-close', onClick: () => onOpenChange?.(false) },
            'close'
          ),
          children
        )
      : null
  return {
    PageHeader,
    HelpTooltip,
    Tooltip: ({ children }: { children: React.ReactNode }) => children,
    Alert: ({ children, role, onClick }: any) =>
      React.createElement('div', { role: role ?? 'alert', onClick }, children),
    Badge: passthrough('span'),
    Button: ({ children, onClick, 'aria-label': ariaLabel, disabled, title }: any) =>
      React.createElement('button', { onClick, 'aria-label': ariaLabel, disabled, title }, children),
    ConfirmDialog: ({ open, title, description, confirmText, cancelText, onConfirm }: any) =>
      open
        ? React.createElement(
            'div',
            { role: 'alertdialog' },
            title,
            description,
            React.createElement(
              'button',
              { onClick: () => onConfirm?.(), 'data-testid': 'confirm-dialog-confirm' },
              confirmText ?? 'confirm'
            ),
            React.createElement('button', { 'data-testid': 'confirm-dialog-cancel' }, cancelText ?? 'cancel')
          )
        : null,
    Dialog: dialog,
    DialogContent: passthrough('div'),
    DialogDescription: passthrough('div'),
    DialogFooter: passthrough('div'),
    DialogHeader: passthrough('div'),
    DialogTitle: passthrough('div'),
    DescriptionSwitch: ({ checked, label, onCheckedChange }: any) =>
      React.createElement('button', { onClick: () => onCheckedChange(!checked) }, label),
    Field: passthrough('div'),
    FieldDescription: passthrough('div'),
    FieldLabel: passthrough('label'),
    Input: passthrough('input'),
    InputGroup: passthrough('div'),
    InputGroupAddon: passthrough('div'),
    InputGroupButton: passthrough('button'),
    InputGroupInput: passthrough('input'),
    DropdownMenu: passthrough('div'),
    DropdownMenuTrigger: ({ children }: any) => children,
    DropdownMenuContent: passthrough('div'),
    DropdownMenuItem: ({ children, onSelect, disabled, 'aria-label': ariaLabel }: any) =>
      React.createElement(
        'button',
        { role: 'menuitem', disabled, 'aria-label': ariaLabel, onClick: () => onSelect?.() },
        children
      )
  }
})

/** The snapshot the shared toast host records for the first reported failure. */
const reportedFailure = (key: string) =>
  appErrorContextService.contextForHostError(key, toastMock.error.mock.calls[0][0])

describe('EnvironmentDependencies', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ipcEventHandlers.clear()
    vi.mocked(semverGt).mockImplementation(() => true)
    setSnapshots({})
    installSettingsRef.value = {
      githubMirror: '',
      githubToken: '',
      npmRegistry: '',
      pipIndexUrl: '',
      verifySignatures: true
    }
    ipcMocks.snapshots.mockImplementation(async () => snapshotRecords.value)
    ipcMocks.installedSizes.mockReset().mockResolvedValue({})
    ipcMocks.latestVersions.mockResolvedValue({})
    ipcMocks.installTool.mockResolvedValue(undefined)
    ipcMocks.addCustomTool.mockResolvedValue(undefined)
    ipcMocks.removeTool.mockResolvedValue({ status: 'removed' })
    ipcMocks.searchRegistry.mockResolvedValue([])
    setInstallSettingsMock.mockResolvedValue(undefined)
    usePreferenceMock.mockImplementation(() => [installSettingsRef.value, setInstallSettingsMock])
  })

  it('serializes whole-setting auto-saves without losing earlier field changes', async () => {
    render(<EnvironmentDependencies />)
    fireEvent.click(await screen.findByLabelText('settings.dependencies.installSettings.title'))
    const mirror = screen.getByPlaceholderText('settings.dependencies.installSettings.githubMirror.placeholder')
    fireEvent.change(mirror, { target: { value: 'https://ghfast.top' } })
    fireEvent.blur(mirror)
    fireEvent.click(screen.getByText('settings.dependencies.installSettings.verifySignatures.label'))

    expect(usePreferenceMock).toHaveBeenCalledWith('feature.binary.install_settings', { optimistic: false })
    await waitFor(() => expect(setInstallSettingsMock).toHaveBeenCalledTimes(2))
    expect(setInstallSettingsMock).toHaveBeenNthCalledWith(1, {
      githubMirror: 'https://ghfast.top',
      githubToken: '',
      npmRegistry: '',
      pipIndexUrl: '',
      verifySignatures: true
    })
    expect(setInstallSettingsMock).toHaveBeenNthCalledWith(2, {
      githubMirror: 'https://ghfast.top',
      githubToken: '',
      npmRegistry: '',
      pipIndexUrl: '',
      verifySignatures: false
    })
  })

  // The dialog traps focus, so a Details control in the window toast would be out of keyboard reach.
  it('reports a failed field write inside the open dialog with Details carrying the raw cause', async () => {
    const writeError = new Error('preference write failed')
    setInstallSettingsMock.mockRejectedValueOnce(writeError)
    render(<EnvironmentDependencies />)
    fireEvent.click(await screen.findByLabelText('settings.dependencies.installSettings.title'))
    const mirror = screen.getByPlaceholderText('settings.dependencies.installSettings.githubMirror.placeholder')
    fireEvent.change(mirror, { target: { value: 'https://ghfast.top' } })
    fireEvent.blur(mirror)

    const dialog = screen.getByRole('dialog')
    expect(await within(dialog).findByText('common.save_failed')).toBeInTheDocument()
    expect(dialog).not.toHaveTextContent('preference write failed')
    expect(toastMock.error).not.toHaveBeenCalled()
    const detail = within(dialog).getByRole('button', { name: /common\.detail/ })
    detail.focus()
    expect(detail).toHaveFocus()
    fireEvent.click(detail)
    await waitFor(() => expect(openErrorDetail).toHaveBeenCalledTimes(1))
    expect(openErrorDetail.mock.calls[0][0].context).toMatchObject({
      message: 'preference write failed',
      operation: 'binary.save_install_settings',
      source: 'settings.dependencies'
    })
  })

  it('reports a field write that fails after the dialog closed through the toast, not the reopened dialog', async () => {
    let rejectWrite!: (error: Error) => void
    setInstallSettingsMock.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectWrite = reject
        })
    )
    render(<EnvironmentDependencies />)
    fireEvent.click(await screen.findByLabelText('settings.dependencies.installSettings.title'))
    fireEvent.click(screen.getByText('settings.dependencies.installSettings.verifySignatures.label'))
    await waitFor(() => expect(setInstallSettingsMock).toHaveBeenCalled())
    fireEvent.click(screen.getByTestId('dialog-close'))
    await act(async () => rejectWrite(new Error('preference write failed')))

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1))
    expect(toastMock.error.mock.calls[0][0]).toMatchObject({ title: 'common.save_failed' })
    expect(reportedFailure('install-settings-save')).toMatchObject({
      message: 'preference write failed',
      operation: 'binary.save_install_settings'
    })
    fireEvent.click(screen.getByLabelText('settings.dependencies.installSettings.title'))
    expect(screen.getByRole('dialog')).not.toHaveTextContent('common.save_failed')
  })

  // The token input catches its own rejected commit, which used to leave only a toast without the cause.
  it('reports a failed token write inside the open dialog and keeps the typed token', async () => {
    setInstallSettingsMock.mockRejectedValueOnce(new Error('token preference write failed'))
    render(<EnvironmentDependencies />)
    fireEvent.click(await screen.findByLabelText('settings.dependencies.installSettings.title'))
    const token = screen.getByLabelText('settings.dependencies.installSettings.githubToken.label')
    fireEvent.change(token, { target: { value: 'typed-token' } })
    fireEvent.blur(token)

    const dialog = screen.getByRole('dialog')
    expect(await within(dialog).findByText('common.save_failed')).toBeInTheDocument()
    expect(token).toHaveValue('typed-token')
    expect(toastMock.error).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: /common\.detail/ }))
    await waitFor(() => expect(openErrorDetail).toHaveBeenCalledTimes(1))
    const { context } = openErrorDetail.mock.calls[0][0]
    expect(context).toMatchObject({
      message: 'token preference write failed',
      operation: 'binary.save_install_settings',
      source: 'settings.dependencies'
    })
    expect(JSON.stringify(context)).not.toContain('typed-token')
  })

  // Other fields save without the typed token, so their success used to hide that the token was never stored.
  it('keeps the token failure visible while other settings save and clears it once the token saves', async () => {
    setInstallSettingsMock.mockRejectedValueOnce(new Error('token preference write failed'))
    render(<EnvironmentDependencies />)
    fireEvent.click(await screen.findByLabelText('settings.dependencies.installSettings.title'))
    const dialog = screen.getByRole('dialog')
    const token = screen.getByLabelText('settings.dependencies.installSettings.githubToken.label')
    fireEvent.change(token, { target: { value: 'typed-token' } })
    fireEvent.blur(token)
    fireEvent.click(screen.getByText('settings.dependencies.installSettings.verifySignatures.label'))

    await waitFor(() => expect(setInstallSettingsMock).toHaveBeenCalledTimes(2))
    await act(async () => {})
    expect(setInstallSettingsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ githubToken: '', verifySignatures: false })
    )
    expect(within(dialog).getByText('common.save_failed')).toBeInTheDocument()
    expect(token).toHaveValue('typed-token')

    fireEvent.blur(token)
    await waitFor(() => expect(within(dialog).queryByText('common.save_failed')).not.toBeInTheDocument())
    expect(setInstallSettingsMock).toHaveBeenLastCalledWith(expect.objectContaining({ githubToken: 'typed-token' }))
  })

  it('reports a token write that fails after the dialog closed through one toast with the cause', async () => {
    const write = Promise.withResolvers<void>()
    setInstallSettingsMock.mockImplementationOnce(() => write.promise)
    render(<EnvironmentDependencies />)
    fireEvent.click(await screen.findByLabelText('settings.dependencies.installSettings.title'))
    const token = screen.getByLabelText('settings.dependencies.installSettings.githubToken.label')
    fireEvent.change(token, { target: { value: 'typed-token' } })
    fireEvent.blur(token)
    await waitFor(() => expect(setInstallSettingsMock).toHaveBeenCalled())
    fireEvent.click(screen.getByTestId('dialog-close'))
    await act(async () => write.reject(new Error('token preference write failed')))

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1))
    expect(toastMock.error.mock.calls[0][0]).toMatchObject({ title: 'common.save_failed' })
    expect(reportedFailure('install-settings-token-save')).toMatchObject({
      message: 'token preference write failed',
      operation: 'binary.save_install_settings'
    })
  })

  it.each(['javascript:alert(1)', 'https://user:password@example.com'])(
    'does not persist invalid install URL %s',
    async (value) => {
      render(<EnvironmentDependencies />)
      fireEvent.click(await screen.findByLabelText('settings.dependencies.installSettings.title'))
      const mirror = screen.getByPlaceholderText('settings.dependencies.installSettings.githubMirror.placeholder')
      fireEvent.change(mirror, { target: { value } })
      fireEvent.blur(mirror)

      expect(setInstallSettingsMock).not.toHaveBeenCalled()
      expect(mirror).toHaveAttribute('aria-invalid', 'true')
    }
  )

  it('renders all preset tools from snapshots', async () => {
    render(<EnvironmentDependencies />)
    expect(await screen.findByText('Bun')).toBeInTheDocument()
    expect(screen.getByText('ripgrep')).toBeInTheDocument()
    expect(screen.getByText('BabelDOC Stream')).toBeInTheDocument()
    expect(screen.getByText('Notion CLI')).toBeInTheDocument()
    expect(screen.queryByText('(ntn)')).not.toBeInTheDocument()
  })

  it('gives the public icon-only dependency actions accessible names', async () => {
    render(<EnvironmentDependencies />)
    expect(await screen.findByLabelText('settings.dependencies.checkUpdates')).toBeInTheDocument()
    expect(screen.getByLabelText('settings.dependencies.installSettings.title')).toBeInTheDocument()
  })

  // A name-only install lets main resolve `latest`, which a lagging PyPI mirror
  // answers with a build Cherry's progress parser predates — flagged outdated by
  // the very next availability check, at the cost of a second full download.
  it('installs the BabelDOC Stream dependency at its pinned version, never latest', async () => {
    setSnapshots({
      'babeldoc-stream': {
        name: 'babeldoc-stream',
        application: { status: 'absent' },
        availability: { source: 'none' }
      }
    })
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('BabelDOC Stream')).closest('[role="listitem"]') as HTMLElement

    fireEvent.click(within(card).getByRole('button', { name: 'settings.mcp.install' }))

    await waitFor(() =>
      expect(ipcMocks.installTool).toHaveBeenCalledWith({
        name: 'babeldoc-stream',
        targetVersion: BABELDOC_MINIMUM_VERSION
      })
    )
  })

  it('keeps a system preset display-only, never shadowing it with a managed copy', async () => {
    setSnapshots({ fd: { name: 'fd', availability: { source: 'system', path: '/usr/local/bin/fd' } } })
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('fd')).closest('[role="listitem"]') as HTMLElement
    expect(card).toHaveTextContent('settings.dependencies.source.system')
    expect(card.querySelector('[title="/usr/local/bin/fd"]')).toBeInTheDocument()
    // Cherry uses the system binary in place — no install action, no remove.
    expect(within(card).queryByText('settings.mcp.install')).not.toBeInTheDocument()
    expect(within(card).queryByLabelText('settings.dependencies.remove')).not.toBeInTheDocument()
    expect(ipcMocks.installTool).not.toHaveBeenCalled()
  })

  it('offers a probe retry for an unknown fixed application without granting uninstall authority', async () => {
    setSnapshots({
      fd: {
        name: 'fd',
        application: { status: 'unknown', reason: 'query_failed' },
        availability: { source: 'system', path: '/usr/local/bin/fd' }
      }
    })
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('fd')).closest('[role="listitem"]') as HTMLElement

    expect(within(card).queryByLabelText('settings.dependencies.remove')).not.toBeInTheDocument()
    fireEvent.click(within(card).getByText('common.retry'))
    await waitFor(() => expect(ipcMocks.installTool).toHaveBeenCalledWith({ name: 'fd' }))
  })

  it('keeps an unknown Retry failure visible on the card', async () => {
    const unknown: BinaryToolSnapshot = {
      name: 'fd',
      application: { status: 'unknown', reason: 'query_failed' },
      availability: { source: 'system', path: '/usr/local/bin/fd' }
    }
    setSnapshots({ fd: unknown })
    ipcMocks.installTool.mockImplementationOnce(async () => {
      setSnapshots({
        fd: {
          ...unknown,
          operation: { status: 'failed', action: 'install', error: 'Cannot determine fd state: query_failed' }
        }
      })
      throw new Error('Cannot determine fd state: query_failed')
    })
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('fd')).closest('[role="listitem"]') as HTMLElement

    fireEvent.click(within(card).getByText('common.retry'))

    expect(await within(card).findByText('settings.dependencies.installError')).toBeInTheDocument()
    expect(within(card).queryByText(/Cannot determine fd state/)).not.toBeInTheDocument()
    expect(within(card).getByRole('button', { name: /common\.detail/ })).toBeInTheDocument()
  })

  it('keeps a mise preset with no application fact display-only without an install retry', async () => {
    setSnapshots({
      gh: { name: 'gh', availability: { source: 'mise', path: '/mise/gh', version: '2.0.0' } }
    })
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('GitHub CLI')).closest('[role="listitem"]') as HTMLElement
    // A mise-runnable tool with no exact-application fact is read-only — no install retry, no remove.
    expect(within(card).queryByText('settings.mcp.install')).not.toBeInTheDocument()
    expect(within(card).queryByLabelText('settings.dependencies.remove')).not.toBeInTheDocument()
  })

  it('keeps a bundled preset read-only without a remove control', async () => {
    setSnapshots({ uv: { name: 'uv', availability: { source: 'bundled', path: '/bundled/uv', version: '1.0.0' } } })
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('uv')).closest('[role="listitem"]') as HTMLElement
    expect(within(card).queryByLabelText('settings.dependencies.remove')).not.toBeInTheDocument()
  })

  it('shows an uninstall control for an applied fixed tool', async () => {
    setSnapshots({ gh: miseSnapshot('gh', 'gh', '2.0.0', true) })
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('GitHub CLI')).closest('[role="listitem"]') as HTMLElement
    expect(within(card).getByLabelText('settings.dependencies.uninstall')).toBeInTheDocument()
    expect(within(card).queryByLabelText('settings.dependencies.remove')).not.toBeInTheDocument()
  })

  it('renders custom tools alongside presets', async () => {
    setSnapshots({ 'my-tool': miseSnapshot('my-tool', 'npm:my-tool', '1.2.3') })
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('my-tool')).closest('[role="listitem"]') as HTMLElement
    expect(card).toHaveTextContent('v1.2.3')
  })

  it('lists installed presets and custom tools before tools that need installation', async () => {
    setSnapshots({
      uv: { name: 'uv', availability: { source: 'bundled', path: '/bundled/uv' } },
      fd: { name: 'fd', availability: { source: 'system', path: '/usr/local/bin/fd' } },
      'missing-tool': {
        name: 'missing-tool',
        definition: { name: 'missing-tool', tool: 'npm:missing-tool' },
        availability: { source: 'none' }
      },
      'ready-tool': miseSnapshot('ready-tool', 'npm:ready-tool')
    })
    render(<EnvironmentDependencies />)
    await screen.findByText('ready-tool')

    const rows = screen.getAllByRole('listitem')
    const installedRows = ['uv', 'fd', 'ready-tool'].map((name) => screen.getByText(name).closest('[role="listitem"]'))
    expect(rows.slice(0, installedRows.length)).toEqual(installedRows)
    expect(rows.at(-1)).toHaveTextContent('missing-tool')
  })

  it('does not render an auto runtime that carries no custom definition', async () => {
    // A mise-installed runtime without a user-added definition mints no inventory
    // card — availability alone never surfaces one.
    setSnapshots({ node: miseSnapshot('node', 'core:node', '22.23.1', false) })
    render(<EnvironmentDependencies />)
    await waitFor(() => expect(ipcMocks.snapshots).toHaveBeenCalled())
    expect(screen.queryByText('node')).not.toBeInTheDocument()
  })

  it('allows a runtime with a definition to be removed even when unavailable', async () => {
    setSnapshots({
      node: { name: 'node', definition: { name: 'node', tool: 'core:node' }, availability: { source: 'none' } }
    })
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('node')).closest('[role="listitem"]') as HTMLElement
    fireEvent.click(within(card).getByLabelText('settings.dependencies.remove'))
    expect(screen.getByRole('alertdialog')).toHaveTextContent('settings.dependencies.removeRuntimeConfirmMessage')
  })

  it('keeps unavailable custom tools removable and installable for recovery', async () => {
    setSnapshots({
      mytool: {
        name: 'mytool',
        definition: { name: 'mytool', tool: 'npm:mytool' },
        application: { status: 'absent' },
        availability: { source: 'none' }
      }
    })
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('mytool')).closest('[role="listitem"]') as HTMLElement
    expect(within(card).getByLabelText('settings.dependencies.remove')).toBeInTheDocument()
    expect(within(card).getByText('settings.mcp.install')).toBeInTheDocument()
  })

  it('never renders an install retry after a custom tool removal failed', async () => {
    setSnapshots({
      mytool: {
        name: 'mytool',
        definition: { name: 'mytool', tool: 'npm:mytool' },
        availability: { source: 'none' },
        operation: { status: 'failed', action: 'remove', error: 'mise uninstall failed' }
      }
    })
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('mytool')).closest('[role="listitem"]') as HTMLElement
    expect(within(card).getByLabelText('settings.dependencies.remove')).toBeEnabled()
    expect(within(card).queryByText('common.retry')).not.toBeInTheDocument()
    expect(within(card).queryByText('settings.mcp.install')).not.toBeInTheDocument()

    expect(within(card).getByText('settings.dependencies.removeError')).toBeInTheDocument()
    expect(within(card).queryByText(/mise uninstall failed/)).not.toBeInTheDocument()
    fireEvent.click(within(card).getByRole('button', { name: /common\.detail/ }))
    expect(await screen.findByRole('dialog')).toHaveTextContent('settings.dependencies.removeError')
    expect(screen.getByRole('dialog')).toHaveTextContent('settings.dependencies.removeErrorHint')
    expect(screen.getByRole('dialog')).not.toHaveTextContent('settings.dependencies.installErrorHint')
  })

  it('disables conflicting settings actions and shows a removal spinner', async () => {
    setSnapshots({
      uv: {
        name: 'uv',
        availability: { source: 'none' },
        // Still exactly applied until the in-flight uninstall completes — the fixed
        // card's backend control authority is the application fact.
        application: { status: 'applied' },
        operation: { status: 'removing' }
      }
    })
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('uv')).closest('[role="listitem"]') as HTMLElement
    expect(await within(card).findByLabelText('settings.dependencies.uninstall')).toBeDisabled()
    expect(within(card).queryByText('settings.dependencies.installing')).not.toBeInTheDocument()
  })

  it('keeps failed installs retryable', async () => {
    setSnapshots({
      uv: {
        name: 'uv',
        availability: { source: 'none' },
        operation: { status: 'failed', action: 'install', error: 'offline' }
      }
    })
    render(<EnvironmentDependencies />)
    expect(await screen.findByText('common.retry')).toBeInTheDocument()
  })

  it('offers retry when a preset is live but an install follow-up failed', async () => {
    setSnapshots({
      uv: {
        name: 'uv',
        availability: { source: 'mise', path: '/mise/uv', version: '1.0.0' },
        operation: {
          status: 'failed',
          action: 'install',
          error: 'preference write failed'
        }
      }
    })
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('uv')).closest('[role="listitem"]') as HTMLElement
    fireEvent.click(within(card).getByText('common.retry'))
    expect(ipcMocks.installTool).toHaveBeenCalledWith({ name: 'uv' })
    expect(within(card).queryByLabelText('settings.dependencies.remove')).not.toBeInTheDocument()
  })

  it('carries the failed update target so a preset Retry repeats the same targeted install', async () => {
    setSnapshots({
      uv: {
        name: 'uv',
        availability: { source: 'mise', path: '/mise/uv', version: '1.0.0' },
        application: { status: 'applied', version: '1.0.0' },
        operation: { status: 'failed', action: 'install', error: 'network is down', targetVersion: '2.0.0' }
      }
    })
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('uv')).closest('[role="listitem"]') as HTMLElement
    fireEvent.click(within(card).getByText('common.retry'))
    // A name-only retry would hit the applied no-op; the retained target re-runs the update.
    expect(ipcMocks.installTool).toHaveBeenCalledWith({ name: 'uv', targetVersion: '2.0.0' })
  })

  it('renders a failed custom install from its definition and lets the user retry', async () => {
    // The definition is persisted before backend work, so a failed custom install
    // still carries one and renders a retryable card.
    setSnapshots({
      mytool: {
        name: 'mytool',
        definition: { name: 'mytool', tool: 'npm:mytool', requestedVersion: '1.0.0' },
        availability: { source: 'none' },
        operation: {
          status: 'failed',
          action: 'install',
          error: 'offline'
        }
      }
    })
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('mytool')).closest('[role="listitem"]') as HTMLElement
    expect(card).toHaveTextContent('npm:mytool')
    // A custom card always exposes Remove.
    expect(within(card).getByLabelText('settings.dependencies.remove')).toBeInTheDocument()
    fireEvent.click(within(card).getByText('common.retry'))
    expect(ipcMocks.installTool).toHaveBeenCalledWith({ name: 'mytool' })
  })

  it('excludes Code CLI snapshots from the dependency grid', async () => {
    setSnapshots({
      claude: miseSnapshot('claude', 'claude'),
      pi: miseSnapshot('pi', 'npm:@earendil-works/pi-coding-agent'),
      'some-agent': miseSnapshot('some-agent', 'npm:some-agent')
    })
    render(<EnvironmentDependencies />)
    expect(await screen.findByText('some-agent')).toBeInTheDocument()
    expect(screen.queryByText('claude')).not.toBeInTheDocument()
    expect(screen.queryByText('pi')).not.toBeInTheDocument()
  })

  it('uses latest versions for exactly applied tools regardless of a custom definition', async () => {
    setSnapshots({ uv: miseSnapshot('uv', 'uv', '1.0.0'), fd: miseSnapshot('fd', 'fd', '1.0.0', false) })
    ipcMocks.latestVersions.mockResolvedValue({ uv: '2.0.0', fd: '2.0.0' })
    render(<EnvironmentDependencies />)
    await waitFor(() => expect(screen.getAllByText('v2.0.0')).toHaveLength(2))
  })

  it('does not render a runtime absent from the live snapshot', async () => {
    render(<EnvironmentDependencies />)
    await waitFor(() => expect(ipcMocks.snapshots).toHaveBeenCalled())
    expect(screen.queryByText('node')).not.toBeInTheDocument()
  })

  it('shows persistent failed-install details without opening a dialog', async () => {
    setSnapshots({
      uv: {
        name: 'uv',
        availability: { source: 'none' },
        operation: { status: 'failed', action: 'install', error: 'offline\\ntimeout' }
      }
    })
    render(<EnvironmentDependencies />)
    expect(await screen.findByText('settings.dependencies.installError')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('does not fetch latest versions in mini mode', async () => {
    render(<EnvironmentDependencies mini />)
    await waitFor(() => expect(ipcMocks.snapshots).toHaveBeenCalled())
    expect(ipcMocks.latestVersions).not.toHaveBeenCalled()
  })

  it('uses the snapshot route instead of legacy inventory or resolution routes', async () => {
    render(<EnvironmentDependencies />)
    await waitFor(() => expect(ipcMocks.snapshots).toHaveBeenCalled())
    expect(ipcMocks.snapshots).toHaveBeenCalledWith(expect.arrayContaining(['uv', 'bun', 'fd']))
  })

  it('updates an applied tool with a one-shot target', async () => {
    setSnapshots({ uv: miseSnapshot('uv', 'uv', '1.0.0') })
    ipcMocks.latestVersions.mockResolvedValue({ uv: '2.0.0' })
    render(<EnvironmentDependencies />)
    fireEvent.click(await screen.findByLabelText('settings.dependencies.update'))
    await waitFor(() => expect(ipcMocks.installTool).toHaveBeenCalledWith({ name: 'uv', targetVersion: '2.0.0' }))
  })

  it('refreshes snapshots when availability changes', async () => {
    render(<EnvironmentDependencies />)
    await waitFor(() => expect(ipcMocks.snapshots).toHaveBeenCalledTimes(1))
    act(() => ipcEventHandlers.get('binary.availability_changed')?.(undefined))
    await waitFor(() => expect(ipcMocks.snapshots).toHaveBeenCalledTimes(2))
  })

  it('re-probes dependency state after a manual update check recovers the backend', async () => {
    const user = userEvent.setup()
    const unknown: BinaryToolSnapshot = {
      name: 'uv',
      application: { status: 'unknown', reason: 'query_failed' },
      availability: { source: 'bundled', path: 'C:\\Cherry\\bin\\uv.exe', version: '0.9.0' }
    }
    const recovered: BinaryToolSnapshot = {
      name: 'uv',
      application: { status: 'absent' },
      availability: unknown.availability
    }
    ipcMocks.snapshots.mockResolvedValueOnce({ uv: unknown }).mockResolvedValue({ uv: recovered })

    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('uv')).closest('[role="listitem"]') as HTMLElement
    expect(within(card).getByText('common.retry')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'settings.dependencies.checkUpdates' }))

    await waitFor(() => expect(within(card).queryByText('common.retry')).not.toBeInTheDocument())
  })

  it('re-probes dependency state even when the version catalog request fails', async () => {
    const user = userEvent.setup()
    const unknown: BinaryToolSnapshot = {
      name: 'uv',
      application: { status: 'unknown', reason: 'query_failed' },
      availability: { source: 'bundled', path: 'C:\\Cherry\\bin\\uv.exe', version: '0.9.0' }
    }
    ipcMocks.snapshots
      .mockResolvedValueOnce({ uv: unknown })
      .mockResolvedValue({ uv: { ...unknown, application: { status: 'absent' } } })
    ipcMocks.latestVersions.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('catalog offline'))

    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('uv')).closest('[role="listitem"]') as HTMLElement
    expect(within(card).getByText('common.retry')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'settings.dependencies.checkUpdates' }))

    await waitFor(() => expect(within(card).queryByText('common.retry')).not.toBeInTheDocument())
    expect(toastMock.error.mock.calls[0][0]).toMatchObject({ title: 'settings.dependencies.updateCheckFailed' })
    expect(reportedFailure('update-check')).toMatchObject({
      message: 'catalog offline',
      operation: 'binary.get_latest_versions'
    })
    expect(toastMock.success).not.toHaveBeenCalled()
  })

  it('keeps Retry and reports the probe error when a manual re-probe returns query_failed', async () => {
    const user = userEvent.setup()
    const unknown: BinaryToolSnapshot = {
      name: 'uv',
      application: { status: 'unknown', reason: 'query_failed' },
      availability: { source: 'bundled', path: 'C:\\Cherry\\bin\\uv.exe', version: '0.9.0' }
    }
    const failedProbe: BinaryToolSnapshot = {
      ...unknown,
      application: { status: 'unknown', reason: 'query_failed', message: 'mise ls failed' }
    }
    ipcMocks.snapshots.mockResolvedValueOnce({ uv: unknown }).mockResolvedValueOnce({ uv: failedProbe })

    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('uv')).closest('[role="listitem"]') as HTMLElement

    await user.click(screen.getByRole('button', { name: 'settings.dependencies.checkUpdates' }))

    await waitFor(() => expect(toastMock.error).toHaveBeenCalled())
    expect(toastMock.error.mock.calls[0][0]).toMatchObject({ title: 'settings.dependencies.updateCheckFailed' })
    expect(reportedFailure('state-probe')).toMatchObject({
      message: 'mise ls failed',
      operation: 'binary.get_tool_snapshots'
    })
    expect(toastMock.success).not.toHaveBeenCalled()
    expect(within(card).getByText('common.retry')).toBeInTheDocument()
  })

  it('does not report success when a concurrent refresh supersedes the manual re-probe', async () => {
    const user = userEvent.setup()
    const unknown: BinaryToolSnapshot = {
      name: 'uv',
      application: { status: 'unknown', reason: 'query_failed', message: 'mise ls failed' },
      availability: { source: 'bundled', path: 'C:\\Cherry\\bin\\uv.exe', version: '0.9.0' }
    }
    const recovered: BinaryToolSnapshot = {
      name: 'uv',
      application: { status: 'absent' },
      availability: unknown.availability
    }
    let resolveManualProbe: (snapshots: Record<string, BinaryToolSnapshot>) => void = () => undefined
    const manualProbe = new Promise<Record<string, BinaryToolSnapshot>>((resolve) => {
      resolveManualProbe = resolve
    })
    ipcMocks.snapshots
      .mockResolvedValueOnce({ uv: unknown })
      .mockReturnValueOnce(manualProbe)
      .mockResolvedValueOnce({ uv: unknown })

    render(<EnvironmentDependencies />)
    await screen.findByText('uv')

    await user.click(screen.getByRole('button', { name: 'settings.dependencies.checkUpdates' }))
    await waitFor(() => expect(ipcMocks.snapshots).toHaveBeenCalledTimes(2))
    act(() => ipcEventHandlers.get('binary.availability_changed')?.(undefined))
    await waitFor(() => expect(ipcMocks.snapshots).toHaveBeenCalledTimes(3))
    act(() => resolveManualProbe({ uv: recovered }))

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'settings.dependencies.checkUpdates' })).toBeEnabled()
    )
    expect(toastMock.success).not.toHaveBeenCalled()
  })

  it('does not restore stale version badges after an availability change', async () => {
    const user = userEvent.setup()
    setSnapshots({ uv: miseSnapshot('uv') })
    let resolveCatalog: (versions: Record<string, string>) => void = () => undefined
    const manualCatalog = new Promise<Record<string, string>>((resolve) => {
      resolveCatalog = resolve
    })
    ipcMocks.latestVersions.mockResolvedValueOnce({}).mockReturnValueOnce(manualCatalog)

    render(<EnvironmentDependencies />)
    await screen.findByText('uv')
    await user.click(screen.getByRole('button', { name: 'settings.dependencies.checkUpdates' }))
    await waitFor(() => expect(ipcMocks.latestVersions).toHaveBeenCalledTimes(2))

    act(() => ipcEventHandlers.get('binary.availability_changed')?.(undefined))
    await act(async () => resolveCatalog({ uv: '9.0.0' }))

    expect(screen.queryByText('v9.0.0')).not.toBeInTheDocument()
    expect(toastMock.success).not.toHaveBeenCalled()
  })

  it('hides the mini warning when bundled core dependencies are available', async () => {
    setSnapshots({
      uv: { name: 'uv', availability: { source: 'bundled', path: '/bundled/uv' } },
      bun: { name: 'bun', availability: { source: 'bundled', path: '/bundled/bun' } }
    })
    const { container } = render(<EnvironmentDependencies mini />)
    await waitFor(() => expect(container).toBeEmptyDOMElement())
  })

  it('shows the mini warning after unavailable snapshots resolve', async () => {
    const { container } = render(<EnvironmentDependencies mini />)
    await waitFor(() => expect(container.querySelector('button')).toBeInTheDocument())
  })

  it('resets a mirror back to default via the default preset item', async () => {
    installSettingsRef.value = {
      githubMirror: 'https://ghfast.top',
      githubToken: '',
      npmRegistry: '',
      pipIndexUrl: '',
      verifySignatures: true
    }
    render(<EnvironmentDependencies />)
    fireEvent.click(await screen.findByLabelText('settings.dependencies.installSettings.title'))
    fireEvent.click(screen.getAllByText('settings.dependencies.installSettings.presetLabels.default')[0])

    await waitFor(() =>
      expect(setInstallSettingsMock).toHaveBeenCalledWith({
        githubMirror: '',
        githubToken: '',
        npmRegistry: '',
        pipIndexUrl: '',
        verifySignatures: true
      })
    )
  })

  it('keeps the saved token out of the editor and clears only on request', async () => {
    installSettingsRef.value.githubToken = '••••••••'
    render(<EnvironmentDependencies />)
    fireEvent.click(await screen.findByLabelText('settings.dependencies.installSettings.title'))
    const token = screen.getByLabelText('settings.dependencies.installSettings.githubToken.label')
    expect(token).toHaveValue('')
    expect(token).toHaveAttribute('type', 'password')
    fireEvent.blur(token)
    expect(setInstallSettingsMock).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /settings\.vault\.clear/ }))
    await waitFor(() =>
      expect(setInstallSettingsMock).toHaveBeenCalledWith(expect.objectContaining({ githubToken: null }))
    )
  })

  it('drops an in-flight registry search on close so stale results cannot reappear on reopen', async () => {
    let resolveSearch!: (value: Array<{ name: string; tool: string }>) => void
    ipcMocks.searchRegistry.mockImplementation(
      () =>
        new Promise<Array<{ name: string; tool: string }>>((resolve) => {
          resolveSearch = resolve
        })
    )
    render(<EnvironmentDependencies />)

    fireEvent.click(screen.getByText('settings.dependencies.addTool'))
    fireEvent.change(screen.getByPlaceholderText('settings.dependencies.searchRegistry'), {
      target: { value: 'node' }
    })
    await waitFor(() => expect(ipcMocks.searchRegistry).toHaveBeenCalled())

    // Close while the request is still in flight, then let it resolve late.
    fireEvent.click(screen.getByTestId('dialog-close'))
    resolveSearch([{ name: 'node', tool: 'core:node' }])

    fireEvent.click(screen.getByText('settings.dependencies.addTool'))
    expect(screen.getByPlaceholderText('settings.dependencies.searchRegistry')).toHaveValue('')
    // The late response settles while this find polls; the invalidated search
    // must never repopulate the reopened dialog with the stale results.
    await expect(screen.findByRole('button', { name: /core:node/ }, { timeout: 400 })).rejects.toThrow()
  })

  it('adds a discovered runtime by its exact recipe without pinning its live version', async () => {
    setSnapshots({ node: miseSnapshot('node', 'core:node', '22.23.1', false) })
    ipcMocks.searchRegistry.mockResolvedValue([{ name: 'node', tool: 'core:node' }])
    render(<EnvironmentDependencies />)

    fireEvent.click(screen.getByText('settings.dependencies.addTool'))
    fireEvent.change(screen.getByPlaceholderText('settings.dependencies.searchRegistry'), {
      target: { value: 'node' }
    })
    fireEvent.click(await screen.findByRole('button', { name: /core:node/ }))
    fireEvent.click(screen.getByText('common.add'))

    // Custom Add sends the recipe exactly as entered — no discovered-runtime
    // version is grafted onto the request — and uses the dedicated route.
    await waitFor(() =>
      expect(ipcMocks.addCustomTool).toHaveBeenCalledWith({
        name: 'node',
        tool: 'core:node',
        requestedVersion: undefined
      })
    )
    expect(ipcMocks.installTool).not.toHaveBeenCalled()
  })

  it('reports a rejected add inside the open add dialog without stacking the install log', async () => {
    ipcMocks.searchRegistry.mockResolvedValue([{ name: 'jq', tool: 'jq' }])
    ipcMocks.addCustomTool.mockRejectedValue(
      new Error("Error invoking remote method 'ipc-api:request': EACCES /Users/x/probe.db")
    )
    render(<EnvironmentDependencies />)

    fireEvent.click(screen.getByText('settings.dependencies.addTool'))
    fireEvent.change(screen.getByPlaceholderText('settings.dependencies.searchRegistry'), {
      target: { value: 'jq' }
    })
    fireEvent.click(await screen.findByRole('button', { name: /jq/ }))
    fireEvent.click(screen.getByText('common.add'))

    expect(await screen.findByText('settings.dependencies.addFailed')).toBeInTheDocument()
    const dialogs = screen.getAllByRole('dialog')
    expect(dialogs).toHaveLength(1)
    expect(dialogs[0]).toHaveTextContent('settings.dependencies.addToolDescription')
    expect(dialogs[0]).not.toHaveTextContent('EACCES')
    expect(dialogs[0]).not.toHaveTextContent('settings.dependencies.installErrorHint')
    expect(within(dialogs[0]).getByRole('button', { name: /common\.detail/ })).toBeInTheDocument()
  })

  it('attributes a late add rejection to the submitted tool, not the one selected since', async () => {
    let rejectAdd!: (error: Error) => void
    ipcMocks.addCustomTool.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectAdd = reject
        })
    )
    ipcMocks.searchRegistry.mockImplementation(async (query: string) => [{ name: query, tool: query }])
    render(<EnvironmentDependencies />)
    const search = (name: string) =>
      fireEvent.change(screen.getByPlaceholderText('settings.dependencies.searchRegistry'), {
        target: { value: name }
      })

    fireEvent.click(screen.getByText('settings.dependencies.addTool'))
    search('jq')
    fireEvent.click(await screen.findByRole('button', { name: /jq/ }))
    fireEvent.click(screen.getByText('common.add'))
    await waitFor(() => expect(ipcMocks.addCustomTool).toHaveBeenCalled())
    search('yq')
    fireEvent.click(await screen.findByRole('button', { name: /yq/ }))
    await act(async () => rejectAdd(new Error('registry refused')))

    fireEvent.click(await screen.findByRole('button', { name: /common\.detail/ }))
    await waitFor(() => expect(openErrorDetail).toHaveBeenCalledTimes(1))
    expect(openErrorDetail.mock.calls[0][0].context).toMatchObject({
      operation: 'binary.add_custom_tool',
      recordId: 'jq'
    })
  })

  // Cancel does not abort the write, so a late rejection must still reach the user, just not the next dialog.
  it('reports an add rejection that settles after dismissal on the page, not in the reopened dialog', async () => {
    let rejectAdd!: (error: Error) => void
    ipcMocks.addCustomTool.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectAdd = reject
        })
    )
    ipcMocks.searchRegistry.mockResolvedValue([{ name: 'jq', tool: 'jq' }])
    render(<EnvironmentDependencies />)

    fireEvent.click(screen.getByText('settings.dependencies.addTool'))
    fireEvent.change(screen.getByPlaceholderText('settings.dependencies.searchRegistry'), {
      target: { value: 'jq' }
    })
    fireEvent.click(await screen.findByRole('button', { name: /jq/ }))
    fireEvent.click(screen.getByText('common.add'))
    await waitFor(() => expect(ipcMocks.addCustomTool).toHaveBeenCalled())
    fireEvent.click(screen.getByTestId('dialog-close'))
    await act(async () => rejectAdd(new Error('registry refused')))

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1))
    expect(toastMock.error.mock.calls[0][0]).toMatchObject({ title: 'settings.dependencies.addFailed' })
    expect(reportedFailure('late-add')).toMatchObject({
      message: 'registry refused',
      operation: 'binary.add_custom_tool',
      recordId: 'jq',
      source: 'settings.dependencies'
    })
    fireEvent.click(screen.getByText('settings.dependencies.addTool'))
    expect(screen.getByRole('dialog')).not.toHaveTextContent('settings.dependencies.addFailed')
  })

  it('warns before removing a managed runtime', async () => {
    setSnapshots({ node: miseSnapshot('node', 'core:node', '22.23.1') })
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('node')).closest('[role="listitem"]') as HTMLElement

    expect(within(card).getByLabelText('settings.dependencies.update')).toBeInTheDocument()
    fireEvent.click(within(card).getByLabelText('settings.dependencies.remove'))
    expect(screen.getByRole('alertdialog')).toHaveTextContent('settings.dependencies.removeRuntimeConfirmMessage')
  })

  it('keeps an unavailable runtime with no definition absent from the snapshot inventory', async () => {
    setSnapshots({ node: { name: 'node', availability: { source: 'none' } } })
    render(<EnvironmentDependencies />)
    await waitFor(() => expect(ipcMocks.snapshots).toHaveBeenCalled())

    expect(screen.queryByText('node')).not.toBeInTheDocument()
  })

  it('keeps a system-satisfied custom tool removable but not installable', async () => {
    setSnapshots({
      mytool: {
        name: 'mytool',
        definition: { name: 'mytool', tool: 'npm:mytool' },
        application: { status: 'absent' },
        availability: { source: 'system', path: '/usr/local/bin/mytool' }
      }
    })
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('mytool')).closest('[role="listitem"]') as HTMLElement

    expect(card).toHaveTextContent('settings.dependencies.source.system')
    expect(within(card).getByLabelText('settings.dependencies.remove')).toBeInTheDocument()
    expect(within(card).queryByLabelText('settings.dependencies.update')).not.toBeInTheDocument()
    expect(within(card).queryByText('settings.mcp.install')).not.toBeInTheDocument()
  })

  it('installs an absent fixed preset by name and offers no uninstall', async () => {
    setSnapshots({
      uv: {
        name: 'uv',
        availability: { source: 'none' },
        application: { status: 'absent' }
      }
    })
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('uv')).closest('[role="listitem"]') as HTMLElement

    // A fixed tool that is absent with no external copy offers Install only — there
    // is nothing applied to uninstall.
    expect(within(card).queryByLabelText('settings.dependencies.remove')).not.toBeInTheDocument()
    fireEvent.click(within(card).getByText('settings.mcp.install'))
    await waitFor(() => expect(ipcMocks.installTool).toHaveBeenCalledWith({ name: 'uv' }))
  })

  it('rejects adding a tool that already exists in the custom snapshots', async () => {
    setSnapshots({ node: miseSnapshot('node', 'core:node', '22.23.1') })
    ipcMocks.searchRegistry.mockResolvedValue([{ name: 'node', tool: 'core:node' }])
    render(<EnvironmentDependencies />)

    fireEvent.click(screen.getByText('settings.dependencies.addTool'))
    fireEvent.change(screen.getByPlaceholderText('settings.dependencies.searchRegistry'), {
      target: { value: 'node' }
    })
    fireEvent.click(await screen.findByRole('button', { name: /core:node/ }))
    fireEvent.click(screen.getByText('common.add'))

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('settings.dependencies.duplicateName'))
    expect(ipcMocks.addCustomTool).not.toHaveBeenCalled()
  })

  it('rejects a reserved Code CLI name even when no CLI snapshot is displayed', async () => {
    ipcMocks.searchRegistry.mockResolvedValue([{ name: 'claude', tool: 'npm:other-claude' }])
    render(<EnvironmentDependencies />)

    fireEvent.click(screen.getByText('settings.dependencies.addTool'))
    fireEvent.change(screen.getByPlaceholderText('settings.dependencies.searchRegistry'), {
      target: { value: 'claude' }
    })
    fireEvent.click(await screen.findByRole('button', { name: /npm:other-claude/ }))
    fireEvent.click(screen.getByText('common.add'))

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('settings.dependencies.duplicateName'))
    expect(ipcMocks.addCustomTool).not.toHaveBeenCalled()
  })

  it('shows no mini warning when system core dependencies are available', async () => {
    setSnapshots({
      uv: { name: 'uv', availability: { source: 'system', path: '/usr/local/bin/uv' } },
      bun: { name: 'bun', availability: { source: 'system', path: '/usr/local/bin/bun' } }
    })
    const { container } = render(<EnvironmentDependencies mini />)

    await waitFor(() => expect(container).toBeEmptyDOMElement())
  })

  it('waits for the snapshot request before showing the mini warning', async () => {
    let resolveSnapshots: (records: Record<string, BinaryToolSnapshot>) => void = () => undefined
    const pendingSnapshots = new Promise<Record<string, BinaryToolSnapshot>>((resolve) => {
      resolveSnapshots = resolve
    })
    ipcMocks.snapshots.mockReturnValueOnce(pendingSnapshots)
    const { container } = render(<EnvironmentDependencies mini />)

    expect(container).toBeEmptyDOMElement()
    resolveSnapshots({})
    await waitFor(() => expect(screen.getByRole('button')).toBeInTheDocument())
  })

  it('keeps the mini warning hidden when the snapshot request fails', async () => {
    ipcMocks.snapshots.mockRejectedValueOnce(new Error('not ready'))
    const { container } = render(<EnvironmentDependencies mini />)

    await waitFor(() => expect(ipcMocks.snapshots).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })

  it('does not show an update for an incomparable installed version', async () => {
    setSnapshots({ uv: miseSnapshot('uv', 'uv', 'nightly') })
    ipcMocks.latestVersions.mockResolvedValue({ uv: '2.0.0' })
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('uv')).closest('[role="listitem"]') as HTMLElement

    await waitFor(() => expect(ipcMocks.latestVersions).toHaveBeenCalledWith(false))
    expect(card).toHaveTextContent('vnightly')
    expect(within(card).queryByText('v2.0.0')).not.toBeInTheDocument()
    expect(within(card).getByLabelText('settings.dependencies.update')).toBeInTheDocument()
  })

  it('does not show an update when the latest version equals the installed version', async () => {
    vi.mocked(semverGt).mockReturnValue(false)
    setSnapshots({ uv: miseSnapshot('uv', 'uv', '1.0.0') })
    ipcMocks.latestVersions.mockResolvedValue({ uv: '1.0.0' })
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('uv')).closest('[role="listitem"]') as HTMLElement

    await waitFor(() => expect(ipcMocks.latestVersions).toHaveBeenCalledWith(false))
    expect(within(card).getAllByText('v1.0.0')).toHaveLength(1)
    expect(within(card).getByLabelText('settings.dependencies.update')).toBeInTheDocument()
  })

  it('does not show an update for a non-semver latest version', async () => {
    setSnapshots({ uv: miseSnapshot('uv', 'uv', '1.0.0') })
    ipcMocks.latestVersions.mockResolvedValue({ uv: 'nightly' })
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('uv')).closest('[role="listitem"]') as HTMLElement

    await waitFor(() => expect(ipcMocks.latestVersions).toHaveBeenCalledWith(false))
    expect(within(card).queryByText('vnightly')).not.toBeInTheDocument()
    expect(within(card).getByLabelText('settings.dependencies.update')).toBeInTheDocument()
  })

  it('clears latest versions when availability changes', async () => {
    setSnapshots({ uv: miseSnapshot('uv', 'uv', '1.0.0') })
    ipcMocks.latestVersions.mockResolvedValue({ uv: '2.0.0' })
    render(<EnvironmentDependencies />)

    await waitFor(() => expect(screen.getByText('v2.0.0')).toBeInTheDocument())
    act(() => ipcEventHandlers.get('binary.availability_changed')?.(undefined))

    await waitFor(() => expect(screen.queryByText('v2.0.0')).not.toBeInTheDocument())
  })

  it('shows persistent failed-install details on demand', async () => {
    setSnapshots({
      uv: {
        name: 'uv',
        availability: { source: 'none' },
        operation: { status: 'failed', action: 'install', error: 'mise failed\nnetwork timeout' }
      }
    })
    render(<EnvironmentDependencies />)
    const failureRow = await screen.findByRole('button', { name: /common\.detail/ })

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    fireEvent.click(failureRow)
    expect(await screen.findByRole('dialog')).toHaveTextContent('mise failed')
    expect(screen.getByRole('dialog')).toHaveTextContent('network timeout')
    expect(screen.getByRole('dialog')).toHaveTextContent('settings.dependencies.installErrorHint')
  })

  it('renders an in-flight install when mounting mid-operation', async () => {
    setSnapshots({
      uv: {
        name: 'uv',
        application: { status: 'absent' },
        availability: { source: 'none' },
        operation: { status: 'installing' }
      }
    })
    render(<EnvironmentDependencies />)

    expect(await screen.findByText('settings.dependencies.installing')).toBeInTheDocument()
    expect(screen.getByText('settings.dependencies.installingHint')).toBeInTheDocument()
  })

  it('offers uninstall for an applied fixed preset', async () => {
    setSnapshots({ uv: miseSnapshot('uv') })
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('uv')).closest('[role="listitem"]') as HTMLElement

    fireEvent.click(within(card).getByLabelText('settings.dependencies.uninstall'))
    expect(screen.getByRole('alertdialog')).toHaveTextContent('settings.dependencies.uninstallConfirmMessage')
    // Fixed tools say Uninstall; custom tools keep the distinct Remove flow.
    expect(screen.getByTestId('confirm-dialog-confirm')).toHaveTextContent('settings.dependencies.uninstall')
    expect(screen.getByTestId('confirm-dialog-cancel')).toHaveTextContent('common.cancel')
  })

  it('offers an explicit definition-only fallback when a custom tool cleanup is blocked', async () => {
    setSnapshots({ mytool: miseSnapshot('mytool', 'npm:mytool', '1.0.0') })
    ipcMocks.removeTool.mockResolvedValueOnce({
      status: 'cleanup_blocked',
      reason: 'cleanup_failed',
      message: 'Tool is still installed after removal: mytool'
    })
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('mytool')).closest('[role="listitem"]') as HTMLElement

    fireEvent.click(within(card).getByLabelText('settings.dependencies.remove'))
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm'))

    await waitFor(() => expect(ipcMocks.removeTool).toHaveBeenCalledWith({ name: 'mytool' }))
    // The block surfaces a second confirmation that explicitly warns the backend
    // files remain when only the portable definition is removed.
    await waitFor(() =>
      expect(screen.getByRole('alertdialog')).toHaveTextContent(
        'settings.dependencies.removeDefinitionOnlyConfirmTitle'
      )
    )
    const fallback = screen.getByRole('alertdialog')
    expect(fallback).toHaveTextContent('settings.dependencies.removeDefinitionOnlyConfirmMessage')
    expect(fallback).toHaveTextContent('Tool is still installed after removal: mytool')

    fireEvent.click(within(fallback).getByTestId('confirm-dialog-confirm'))
    await waitFor(() => expect(ipcMocks.removeTool).toHaveBeenCalledWith({ name: 'mytool', definitionOnly: true }))
  })

  it('lists blocking dependents before offering definition-only removal', async () => {
    setSnapshots({ node: miseSnapshot('node', 'node', '22.0.0') })
    ipcMocks.removeTool.mockResolvedValueOnce({
      status: 'cleanup_blocked',
      reason: 'dependency_blocked',
      dependents: ['npm:alpha', 'npm:beta'],
      message: 'Cannot remove node while installed tools depend on it'
    })
    render(<EnvironmentDependencies />)
    const card = (await screen.findAllByText('node'))[0].closest('[role="listitem"]') as HTMLElement

    fireEvent.click(within(card).getByLabelText('settings.dependencies.remove'))
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm'))

    await waitFor(() =>
      expect(screen.getByRole('alertdialog')).toHaveTextContent(
        'settings.dependencies.removeDefinitionOnlyConfirmTitle'
      )
    )
    const fallback = screen.getByRole('alertdialog')
    expect(fallback).toHaveTextContent('settings.dependencies.removeDefinitionOnlyDependents')
    expect(fallback).toHaveTextContent('npm:alpha, npm:beta')
  })

  it('titles a rejected removal toast with the translated conclusion and keeps the raw error as its cause', async () => {
    setSnapshots({ gh: miseSnapshot('gh', 'gh', '2.0.0') })
    const removeError = new Error('EACCES: permission denied')
    ipcMocks.removeTool.mockRejectedValueOnce(removeError)
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('GitHub CLI')).closest('[role="listitem"]') as HTMLElement

    fireEvent.click(within(card).getByLabelText('settings.dependencies.uninstall'))
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm'))

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(expect.objectContaining({ cause: removeError })))
    expect(toastMock.error.mock.calls[0][0]).toMatchObject({ title: 'settings.dependencies.removeError' })
    expect(reportedFailure('remove-tool')).toMatchObject({
      message: 'EACCES: permission denied',
      operation: 'binary.remove_tool',
      recordId: 'gh'
    })
  })

  it('reports a rejected definition-only removal with its own operation', async () => {
    setSnapshots({ mytool: miseSnapshot('mytool', 'npm:mytool', '1.0.0') })
    ipcMocks.removeTool
      .mockResolvedValueOnce({ status: 'cleanup_blocked', reason: 'cleanup_failed', message: 'still installed' })
      .mockRejectedValueOnce(new Error('EBUSY: definition locked'))
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('mytool')).closest('[role="listitem"]') as HTMLElement

    fireEvent.click(within(card).getByLabelText('settings.dependencies.remove'))
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm'))
    await waitFor(() =>
      expect(screen.getByRole('alertdialog')).toHaveTextContent(
        'settings.dependencies.removeDefinitionOnlyConfirmTitle'
      )
    )
    fireEvent.click(within(screen.getByRole('alertdialog')).getByTestId('confirm-dialog-confirm'))

    await waitFor(() => expect(toastMock.error).toHaveBeenCalled())
    expect(reportedFailure('remove-definition')).toMatchObject({
      message: 'EBUSY: definition locked',
      operation: 'binary.remove_tool_definition',
      recordId: 'mytool'
    })
  })

  it('shows a removal error with no definition fallback when a fixed tool cleanup is blocked', async () => {
    setSnapshots({ gh: miseSnapshot('gh', 'gh', '2.0.0') })
    ipcMocks.removeTool.mockResolvedValueOnce({
      status: 'cleanup_blocked',
      reason: 'conflict',
      message: 'gh resolves to a conflicting installation and cannot be safely removed'
    })
    render(<EnvironmentDependencies />)
    const card = (await screen.findByText('GitHub CLI')).closest('[role="listitem"]') as HTMLElement

    fireEvent.click(within(card).getByLabelText('settings.dependencies.uninstall'))
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm'))

    const errorDialog = await screen.findByRole('dialog')
    expect(errorDialog).toHaveTextContent('gh resolves to a conflicting installation and cannot be safely removed')
    expect(errorDialog).toHaveTextContent('settings.dependencies.removeError')
    expect(errorDialog).toHaveTextContent('settings.dependencies.removeErrorHint')
    // A fixed tool has no definition to drop — only the error, never a fallback.
    expect(ipcMocks.removeTool).toHaveBeenCalledTimes(1)
    expect(ipcMocks.removeTool).not.toHaveBeenCalledWith({ name: 'gh', definitionOnly: true })
  })

  describe('installed sizes', () => {
    const deferred = <T,>() => {
      let resolve!: (value: T) => void
      let reject!: (error: Error) => void
      const promise = new Promise<T>((done, fail) => {
        resolve = done
        reject = fail
      })
      return { promise, resolve, reject }
    }
    const sizeText = /\b(?:KB|MB|GB)\b/

    afterEach(() => vi.restoreAllMocks())

    it('U1 keeps both tool rows usable while loading sizes and shows formatted bytes in their help', async () => {
      const user = userEvent.setup()
      const sizes = deferred<BinaryToolInstalledSizes>()
      ipcMocks.installedSizes.mockReturnValueOnce(sizes.promise)
      setSnapshots({
        uv: miseSnapshot('uv', 'uv', '1.0.0', false),
        custom: miseSnapshot('custom', 'github:example/custom'),
        codex: miseSnapshot('codex', 'npm:codex'),
        node: miseSnapshot('node', 'core:node', '22.0.0', false)
      })
      render(<EnvironmentDependencies />)
      await waitFor(() => expect(ipcMocks.installedSizes).toHaveBeenCalledOnce())
      const cards = screen.getAllByRole('listitem')
      expect(cards.some((card) => within(card).queryByText('custom'))).toBe(true)
      expect(screen.getAllByLabelText('settings.dependencies.update')).toHaveLength(2)
      expect(screen.queryByText(sizeText)).not.toBeInTheDocument()
      expect(ipcMocks.installedSizes.mock.calls[0][0]).toContain('custom')
      expect(ipcMocks.installedSizes.mock.calls[0][0]).not.toContain('codex')
      expect(ipcMocks.installedSizes.mock.calls[0][0]).not.toContain('node')
      await act(async () => sizes.resolve({ uv: 1_048_576, custom: 2_097_152 }))
      expect(screen.queryByText(sizeText)).not.toBeInTheDocument()

      const presetHelp = screen.getByRole('img', { name: 'settings.dependencies.tools.uv' })
      await user.hover(presetHelp)
      const tooltip = await screen.findByRole('tooltip')
      expect(tooltip).toHaveTextContent('settings.dependencies.tools.uv')
      expect(tooltip).toHaveTextContent('1.0 MB')
      await user.keyboard('{Escape}')
      await user.unhover(presetHelp)
      await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())
      await user.hover(screen.getByRole('img', { name: 'files.size 2.0 MB' }))
      expect(await screen.findByRole('tooltip')).toHaveTextContent('2.0 MB')
    })

    it.each(['null', 'missing', 'reject'])(
      'U2 keeps %s sizes entirely silent and preserves operations',
      async (scenario) => {
        setSnapshots({ uv: miseSnapshot('uv', 'uv', '1.0.0', false), custom: miseSnapshot('custom') })
        const error = vi.spyOn(loggerService, 'error').mockImplementation(() => undefined)
        if (scenario === 'reject') ipcMocks.installedSizes.mockRejectedValueOnce(new Error('size failed'))
        else ipcMocks.installedSizes.mockResolvedValueOnce(scenario === 'null' ? { uv: null, custom: null } : {})
        render(<EnvironmentDependencies />)
        await waitFor(() => expect(ipcMocks.installedSizes).toHaveBeenCalledOnce())
        await act(async () => undefined)
        expect(screen.queryByText(sizeText)).not.toBeInTheDocument()
        expect(screen.queryByText(/Unknown|^N\/A$|^—$|size failed/)).not.toBeInTheDocument()
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
        expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
        expect(screen.getAllByLabelText('settings.dependencies.update')).toHaveLength(2)
        expect(toastMock.error).not.toHaveBeenCalled()
        expect(error).not.toHaveBeenCalled()
      }
    )

    it('U2 distinguishes actual zero bytes from missing data', async () => {
      const user = userEvent.setup()
      setSnapshots({ uv: miseSnapshot('uv', 'uv', '1.0.0', false) })
      ipcMocks.installedSizes.mockResolvedValueOnce({ uv: 0 })
      render(<EnvironmentDependencies />)
      await user.hover(screen.getByRole('img', { name: 'settings.dependencies.tools.uv' }))
      expect(await screen.findByRole('tooltip')).toHaveTextContent('0 B')
    })

    it('U3 invalidates immediately on events, while snapshots wait, and ignores an old rejection after new success', async () => {
      const user = userEvent.setup()
      setSnapshots({ uv: miseSnapshot('uv', 'uv', '1.0.0', false) })
      const first = deferred<BinaryToolInstalledSizes>()
      const second = deferred<BinaryToolInstalledSizes>()
      const nextSnapshots = deferred<Record<string, BinaryToolSnapshot>>()
      ipcMocks.installedSizes
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise)
        .mockResolvedValueOnce({ uv: 2_097_152 })
      render(<EnvironmentDependencies />)
      await waitFor(() => expect(ipcMocks.installedSizes).toHaveBeenCalledTimes(1))
      ipcMocks.snapshots.mockReturnValueOnce(nextSnapshots.promise)
      act(() => ipcEventHandlers.get('binary.availability_changed')?.(undefined))
      await act(async () => first.resolve({ uv: 1_048_576 }))
      expect(screen.queryByText(sizeText)).not.toBeInTheDocument()
      await act(async () => nextSnapshots.resolve({ uv: miseSnapshot('uv', 'uv', '2.0.0', false) }))
      await waitFor(() => expect(ipcMocks.installedSizes).toHaveBeenCalledTimes(2))
      act(() => ipcEventHandlers.get('binary.availability_changed')?.(undefined))
      await user.hover(screen.getByRole('img', { name: 'settings.dependencies.tools.uv' }))
      expect(await screen.findByRole('tooltip')).toHaveTextContent('2.0 MB')
      await act(async () => second.reject(new Error('late size failure')))
      expect(screen.getByRole('tooltip')).toHaveTextContent('2.0 MB')
      expect(toastMock.error).not.toHaveBeenCalled()
    })

    it('U3 does not resurrect a removed custom card from an old size response', async () => {
      const user = userEvent.setup()
      setSnapshots({ custom: miseSnapshot('custom', 'github:example/custom') })
      const old = deferred<BinaryToolInstalledSizes>()
      ipcMocks.installedSizes.mockReturnValueOnce(old.promise)
      ipcMocks.removeTool.mockImplementationOnce(async () => {
        setSnapshots({})
        return { status: 'removed' }
      })
      render(<EnvironmentDependencies />)
      await waitFor(() => expect(ipcMocks.installedSizes).toHaveBeenCalledTimes(1))
      await user.click(screen.getByLabelText('settings.dependencies.remove'))
      await user.click(screen.getByTestId('confirm-dialog-confirm'))
      await waitFor(() => expect(screen.queryByText('custom')).not.toBeInTheDocument())
      await act(async () => old.resolve({ custom: 1_048_576 }))
      expect(screen.queryByText('custom')).not.toBeInTheDocument()
      expect(screen.queryByText(sizeText)).not.toBeInTheDocument()
      expect(ipcMocks.installedSizes.mock.lastCall?.[0]).not.toContain('custom')
    })

    it('U4 never requests sizes in mini mode and preserves the dependency warning', async () => {
      ipcMocks.installedSizes.mockResolvedValue({ uv: 1_048_576 })
      render(<EnvironmentDependencies mini />)
      expect(await screen.findByRole('button', { name: 'settings.dependencies.title' })).toBeInTheDocument()
      expect(ipcMocks.installedSizes).not.toHaveBeenCalled()
      expect(screen.queryByText(sizeText)).not.toBeInTheDocument()
    })
  })
})
