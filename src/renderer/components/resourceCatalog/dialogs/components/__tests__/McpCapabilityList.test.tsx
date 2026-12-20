import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { toast } from '@renderer/services/toast'
import { DataApiErrorFactory, ErrorCode } from '@shared/data/api/errors'
import type { McpServer } from '@shared/data/types/mcpServer'

import { McpCapabilityList } from '../McpCapabilityList'

const { mcp, installPreset, toastError } = vi.hoisted(() => ({
  mcp: { servers: [] as Partial<McpServer>[], addMcpServer: vi.fn(), importMcpServers: vi.fn(), importError: vi.fn() },
  installPreset: vi.fn(),
  toastError: vi.fn()
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))
vi.mock('@renderer/hooks/useMcpServer', () => ({
  useMcpServers: () => ({
    mcpServers: mcp.servers,
    addMcpServer: mcp.addMcpServer,
    importMcpServers: mcp.importMcpServers,
    isLoading: false
  })
}))
vi.mock('@renderer/hooks/useMcpRuntimeStatus', () => ({ useMcpRuntimeStatusMap: () => ({}) }))
vi.mock('@renderer/services/toast', () => ({ toast: { error: toastError, success: vi.fn() } }))
vi.mock('@renderer/components/mcp/QuickCreateMcpServerDialog', () => ({
  // The real dialog creates manual servers inactive.
  default: ({ open, onCreate }: { open: boolean; onCreate: (dto: object) => Promise<void> }) =>
    open ? (
      <div role="dialog" aria-label="quick create">
        <button type="button" onClick={() => void onCreate({ name: 'Manual', type: 'stdio', isActive: false })}>
          save manual
        </button>
      </div>
    ) : null
}))
vi.mock('@renderer/components/mcp/AddMcpServerModal', () => ({
  default: ({
    visible,
    initialImportMethod,
    onSuccess
  }: {
    visible: boolean
    initialImportMethod: string
    onSuccess: (dtos: object[]) => Promise<unknown>
  }) =>
    visible ? (
      <div role="dialog" aria-label={`import ${initialImportMethod}`}>
        <button type="button" onClick={() => void onSuccess([{ name: 'A' }, { name: 'B' }]).catch(mcp.importError)}>
          import two
        </button>
      </div>
    ) : null
}))

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  HTMLElement.prototype.hasPointerCapture ??= () => false
  HTMLElement.prototype.releasePointerCapture ??= () => {}
  HTMLElement.prototype.scrollIntoView = () => {}
})

const FETCH = '@cherry/fetch'
const CALENDAR = '@cherry/apple-calendar'
const ENABLE_ALL = 'library.config.agent.section.tools.skills_enable_all'

function Harness() {
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  return (
    <>
      <McpCapabilityList
        selectedIds={selectedIds}
        onSelectedIdsChange={setSelectedIds}
        emptyLabel="No MCP servers"
        portalContainer={null}
      />
      <output data-testid="selected">{selectedIds.join(',')}</output>
    </>
  )
}

describe('McpCapabilityList', () => {
  beforeEach(() => {
    mcp.servers = [{ id: 'mcp-github', name: 'GitHub', type: 'stdio', isActive: true }]
    MockUseDataApiUtils.resetMocks()
    mcp.addMcpServer.mockReset()
    mcp.importMcpServers.mockReset()
    mcp.importError.mockReset()
    vi.mocked(toast.success).mockClear()
    installPreset.mockReset()
    MockUseDataApiUtils.mockMutationWithTrigger('POST', '/mcp-servers/install-preset', installPreset)
    toastError.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('offers featured servers that need no configuration, never ones that do', () => {
    render(<Harness />)

    expect(screen.getByRole('switch', { name: FETCH })).not.toBeChecked()
    expect(screen.queryByRole('switch', { name: '@cherry/brave-search' })).not.toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: '@cherry/browser' })).not.toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: '@cherry/nowledge-mem' })).not.toBeInTheDocument()
  })

  it('installs a featured server once, active, and binds its new ID', async () => {
    const user = userEvent.setup()
    let finishInstall: (server: Partial<McpServer>) => void = () => {}
    installPreset.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishInstall = resolve
        })
    )
    render(<Harness />)

    await user.click(screen.getByRole('switch', { name: FETCH }))
    expect(screen.getByRole('switch', { name: FETCH })).toHaveAttribute('aria-busy', 'true')
    await user.click(screen.getByRole('switch', { name: FETCH }))

    finishInstall({ id: 'mcp-fetch-new', name: FETCH })
    await waitFor(() => expect(screen.getByTestId('selected')).toHaveTextContent('mcp-fetch-new'))
    expect(installPreset).toHaveBeenCalledTimes(1)
    expect(installPreset).toHaveBeenCalledWith({ body: { name: FETCH, activate: true } })
  })

  it('leaves a featured server off and reports the error when it fails to install', async () => {
    const user = userEvent.setup()
    installPreset.mockRejectedValue(new Error('npm offline'))
    render(<Harness />)

    await user.click(screen.getByRole('switch', { name: FETCH }))

    await waitFor(() => expect(toastError).toHaveBeenCalledWith(expect.stringContaining('npm offline')))
    expect(screen.getByRole('switch', { name: FETCH })).not.toBeChecked()
    expect(screen.getByTestId('selected').textContent).toBe('')
  })

  it('asks for calendar access before installing Apple Calendar from its switch', async () => {
    const user = userEvent.setup()
    let answer: () => void = () => {}
    const request = vi.spyOn(window.api.ipcApi, 'request').mockImplementation(async (route) => {
      if (route === 'system.mac.calendar_access_status') return { ok: true, data: 'not-determined' }
      if (route === 'system.mac.request_calendar_access')
        return new Promise((resolve) => (answer = () => resolve({ ok: true, data: 'denied' })))
      return { ok: true, data: [] }
    })
    installPreset.mockResolvedValue({ id: 'mcp-calendar-new', name: CALENDAR })
    render(<Harness />)

    await user.click(screen.getByRole('switch', { name: CALENDAR }))
    await waitFor(() => expect(request).toHaveBeenCalledWith('system.mac.request_calendar_access', undefined))
    expect(installPreset).not.toHaveBeenCalled()

    // The server is installed and bound whatever the answer, as its settings switch enables it.
    answer()
    await waitFor(() => expect(screen.getByTestId('selected')).toHaveTextContent('mcp-calendar-new'))
    expect(installPreset).toHaveBeenCalledExactlyOnceWith({ body: { name: CALENDAR, activate: true } })
  })

  it('shows Apple Calendar as busy while macOS asks for access, and asks only once', async () => {
    const user = userEvent.setup()
    let answer: () => void = () => {}
    const request = vi.spyOn(window.api.ipcApi, 'request').mockImplementation(async (route) => {
      if (route === 'system.mac.calendar_access_status') return { ok: true, data: 'not-determined' }
      if (route === 'system.mac.request_calendar_access')
        return new Promise((resolve) => (answer = () => resolve({ ok: true, data: 'full-access' })))
      return { ok: true, data: [] }
    })
    installPreset.mockResolvedValue({ id: 'mcp-calendar-new', name: CALENDAR })
    render(<Harness />)

    await user.click(screen.getByRole('switch', { name: CALENDAR }))
    await waitFor(() => expect(request).toHaveBeenCalledWith('system.mac.request_calendar_access', undefined))
    expect(screen.getByRole('switch', { name: CALENDAR })).toHaveAttribute('aria-busy', 'true')
    await user.click(screen.getByRole('switch', { name: CALENDAR }))

    answer()
    await waitFor(() => expect(screen.getByTestId('selected')).toHaveTextContent('mcp-calendar-new'))
    expect(request.mock.calls.filter(([route]) => route === 'system.mac.request_calendar_access')).toHaveLength(1)
    expect(installPreset).toHaveBeenCalledTimes(1)
  })

  it('enables installed servers with Enable all without installing featured ones', async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByRole('switch', { name: ENABLE_ALL }))

    expect(screen.getByTestId('selected').textContent).toBe('mcp-github')
    expect(installPreset).not.toHaveBeenCalled()
  })

  it('offers adding manually or importing JSON, each in its own dialog', async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByRole('button', { name: 'library.config.tools.add_mcp' }))
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'library.config.tools.add_manually',
      'settings.mcp.addServer.importFrom.json'
    ])
    await user.click(screen.getByRole('menuitem', { name: 'settings.mcp.addServer.importFrom.json' }))
    expect(screen.getByRole('dialog', { name: 'import json' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'library.config.tools.add_mcp' }))
    await user.click(screen.getByRole('menuitem', { name: 'library.config.tools.add_manually' }))
    expect(screen.getByRole('dialog', { name: 'quick create' })).toBeInTheDocument()
  })

  // A server added from this list is meant for this resource; an inactive one could not be bound at all.
  it('turns on a manually added server and binds it', async () => {
    const user = userEvent.setup()
    mcp.addMcpServer.mockImplementation(async (dto: object) => ({ ...dto, id: 'mcp-manual' }))
    render(<Harness />)

    await user.click(screen.getByRole('button', { name: 'library.config.tools.add_mcp' }))
    await user.click(screen.getByRole('menuitem', { name: 'library.config.tools.add_manually' }))
    await user.click(screen.getByRole('button', { name: 'save manual' }))

    await waitFor(() => expect(screen.getByTestId('selected')).toHaveTextContent('mcp-manual'))
    expect(mcp.addMcpServer.mock.calls[0][0]).toMatchObject({ name: 'Manual', isActive: true })
  })

  it('binds every server imported from JSON', async () => {
    const user = userEvent.setup()
    mcp.importMcpServers.mockResolvedValue([{ id: 'mcp-A' }, { id: 'mcp-B' }])
    render(<Harness />)

    await user.click(screen.getByRole('button', { name: 'library.config.tools.add_mcp' }))
    await user.click(screen.getByRole('menuitem', { name: 'settings.mcp.addServer.importFrom.json' }))
    await user.click(screen.getByRole('button', { name: 'import two' }))

    expect(mcp.importMcpServers).toHaveBeenCalledExactlyOnceWith([{ name: 'A' }, { name: 'B' }])
    expect(screen.getByTestId('selected')).toHaveTextContent('mcp-A,mcp-B')
    expect(screen.queryByRole('dialog', { name: 'import json' })).not.toBeInTheDocument()
  })

  it('keeps the import open without binding any IDs on conflict', async () => {
    const user = userEvent.setup()
    const conflict = DataApiErrorFactory.create(ErrorCode.CONFLICT, 'Duplicate server')
    mcp.importMcpServers.mockRejectedValue(conflict)
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: 'library.config.tools.add_mcp' }))
    await user.click(screen.getByRole('menuitem', { name: 'settings.mcp.addServer.importFrom.json' }))
    await user.click(screen.getByRole('button', { name: 'import two' }))

    expect(toast.success).not.toHaveBeenCalled()
    expect(mcp.importError).toHaveBeenCalledWith(conflict)
    expect(screen.getByRole('dialog', { name: 'import json' })).toBeVisible()
    expect(screen.getByTestId('selected')).toBeEmptyDOMElement()
  })
})
