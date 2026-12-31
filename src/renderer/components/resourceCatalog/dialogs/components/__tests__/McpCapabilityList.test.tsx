import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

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

const PYTHON = '@cherry/python'
const ENABLE_ALL = 'library.config.agent.section.tools.skills_enable_all'

function Harness({ kind = 'agent' }: { kind?: 'agent' | 'assistant' }) {
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  return (
    <>
      <McpCapabilityList
        kind={kind}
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

  it('reserves the hosted server switch for Agents while keeping ordinary MCP options', () => {
    mcp.servers.push({
      id: 'review',
      name: 'GitHub review',
      type: 'inMemory',
      sourcePluginId: 'cherry.github',
      isActive: true
    })
    const { rerender } = render(<Harness kind="agent" />)
    expect(screen.getByRole('switch', { name: 'GitHub review' })).not.toBeChecked()
    rerender(<Harness kind="assistant" />)
    expect(screen.queryByRole('switch', { name: 'GitHub review' })).not.toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'GitHub' })).toBeInTheDocument()
  })

  it('offers featured servers that need no configuration, never ones that do', () => {
    render(<Harness />)

    expect(screen.getByRole('switch', { name: PYTHON })).not.toBeChecked()
    expect(screen.queryByRole('switch', { name: '@cherry/dify-knowledge' })).not.toBeInTheDocument()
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

    await user.click(screen.getByRole('switch', { name: PYTHON }))
    expect(screen.getByRole('switch', { name: PYTHON })).toHaveAttribute('aria-busy', 'true')
    await user.click(screen.getByRole('switch', { name: PYTHON }))

    finishInstall({ id: 'mcp-python-new', name: PYTHON })
    await waitFor(() => expect(screen.getByTestId('selected')).toHaveTextContent('mcp-python-new'))
    expect(installPreset).toHaveBeenCalledTimes(1)
    expect(installPreset).toHaveBeenCalledWith({ body: { name: PYTHON, activate: true } })
  })

  it('leaves a featured server off and reports the error when it fails to install', async () => {
    const user = userEvent.setup()
    installPreset.mockRejectedValue(new Error('npm offline'))
    render(<Harness />)

    await user.click(screen.getByRole('switch', { name: PYTHON }))

    await waitFor(() => expect(toastError).toHaveBeenCalledWith(expect.stringContaining('npm offline')))
    expect(screen.getByRole('switch', { name: PYTHON })).not.toBeChecked()
    expect(screen.getByTestId('selected').textContent).toBe('')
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
