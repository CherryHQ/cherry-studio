import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SWRConfig } from 'swr'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { toast } from '@renderer/services/toast'
import { DataApiErrorFactory, ErrorCode } from '@shared/data/api/errors'
import type { ProtocolMcpInstallRequest, ProtocolMcpServerInstall } from '@shared/data/types/mcpProtocolInstall'
import type { McpServer } from '@shared/data/types/mcpServer'

import McpServersList from '../McpServersList'

const mocks = vi.hoisted(() => ({
  addMcpServer: vi.fn(),
  importMcpServers: vi.fn(),
  importError: vi.fn(),
  ipcRequest: vi.fn(),
  navigate: vi.fn(),
  pendingProtocolInstalls: [] as ProtocolMcpInstallRequest[],
  protocolInstallRequestId: 'request-1',
  refetch: vi.fn(),
  servers: [] as McpServer[]
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    useDndReorder: () => ({ onSortEnd: vi.fn() })
  }
})

vi.mock('@renderer/hooks/useMcpServer', () => ({
  useMcpServers: () => ({
    mcpServers: mocks.servers,
    addMcpServer: mocks.addMcpServer,
    importMcpServers: mocks.importMcpServers,
    reorderMcpServers: vi.fn(),
    refetch: mocks.refetch
  })
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.ipcRequest }
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate,
  useSearch: () => ({ protocolInstallRequestId: mocks.protocolInstallRequestId })
}))

vi.mock('@renderer/components/dependencies/EnvironmentDependencies', () => ({ default: () => null }))
vi.mock('@renderer/components/mcp/AddMcpServerModal', () => ({
  default: ({ visible, onSuccess }: { visible: boolean; onSuccess: (dtos: object[]) => Promise<unknown> }) =>
    visible ? (
      <button type="button" onClick={() => void onSuccess([{ name: 'A' }, { name: 'B' }]).catch(mocks.importError)}>
        Import two
      </button>
    ) : null
}))
vi.mock('@renderer/components/mcp/QuickCreateMcpServerDialog', () => ({ default: () => null }))
vi.mock('../McpServerCard', () => ({ default: ({ server }: { server: McpServer }) => <span>{server.name}</span> }))

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<object>()
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string) =>
        ({
          'settings.mcp.exportAsJson': 'Export as JSON',
          'settings.mcp.exportFailed': 'Failed to export MCP servers',
          'common.add': 'Add',
          'settings.mcp.search.tooltip': 'Search MCP servers',
          'common.no_results': 'No results'
        })[key] ?? key
    })
  }
})

const protocolServers: ProtocolMcpServerInstall[] = [
  {
    name: 'first-server',
    type: 'stdio',
    command: 'npx',
    installSource: 'protocol',
    isActive: false,
    isTrusted: false,
    installedAt: 1
  },
  {
    name: 'second-server',
    type: 'stdio',
    command: 'uvx',
    installSource: 'protocol',
    isActive: false,
    isTrusted: false,
    installedAt: 2
  }
]

describe('McpServersList protocol install', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.servers = []
    mocks.protocolInstallRequestId = 'request-1'
    mocks.pendingProtocolInstalls = [{ requestId: 'request-1', servers: protocolServers }]
    mocks.ipcRequest.mockImplementation(async (route: string, input?: { requestId: string }) => {
      if (route === 'mcp.protocol_install.list_pending') {
        return mocks.pendingProtocolInstalls
      }
      if (route === 'mcp.preset.list_unsupported') return []

      const request = mocks.pendingProtocolInstalls.find(({ requestId }) => requestId === input?.requestId)
      if (route === 'mcp.protocol_install.install') {
        if (!request) throw new Error('request not found')
        mocks.pendingProtocolInstalls = mocks.pendingProtocolInstalls.filter(
          ({ requestId }) => requestId !== input?.requestId
        )
        return request.servers.map((server) => ({ ...server, id: `${server.name}-id` }))
      }

      if (route === 'mcp.protocol_install.cancel') {
        mocks.pendingProtocolInstalls = mocks.pendingProtocolInstalls.filter(
          ({ requestId }) => requestId !== input?.requestId
        )
        return undefined
      }

      throw new Error(`unexpected route: ${route}`)
    })
    mocks.refetch.mockResolvedValue(undefined)
  })

  it('waits for install confirmation, creates in order, and requests run confirmation for the last server', async () => {
    const user = userEvent.setup()
    render(<McpServersList />)

    expect(await screen.findByText('first-server')).toBeInTheDocument()
    expect(screen.getByText('second-server')).toBeInTheDocument()
    expect(mocks.ipcRequest).toHaveBeenCalledWith('mcp.protocol_install.list_pending')

    await user.click(screen.getByRole('button', { name: 'settings.mcp.install' }))

    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('mcp.protocol_install.install', { requestId: 'request-1' })
    )
    expect(mocks.refetch).toHaveBeenCalledOnce()
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({
        to: '/app/marketplace/mcp/$serverId',
        params: { serverId: 'second-server-id' },
        search: { autoEnable: 'true' }
      })
    )
  })

  it('restores a pending request after remount and removes it only after cancellation', async () => {
    const user = userEvent.setup()
    const view = render(<McpServersList />)

    expect(await screen.findByText('first-server')).toBeInTheDocument()
    view.unmount()
    render(<McpServersList />)
    expect(await screen.findByText('first-server')).toBeInTheDocument()
    expect(mocks.ipcRequest.mock.calls.filter(([route]) => route === 'mcp.protocol_install.list_pending')).toHaveLength(
      2
    )

    await user.click(screen.getByRole('button', { name: 'common.cancel' }))
    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('mcp.protocol_install.cancel', { requestId: 'request-1' })
    )
    expect(screen.queryByText('first-server')).not.toBeInTheDocument()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it('retains the canceled request through its exit before showing the next request', async () => {
    const getComputedStyle = window.getComputedStyle
    const styleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => {
      const styles = getComputedStyle(element)
      return new Proxy(styles, {
        get(target, property, receiver) {
          if (property === 'animationName') return element.getAttribute('data-state') === 'closed' ? 'exit' : 'enter'
          if (property === 'display') return 'grid'
          return Reflect.get(target, property, receiver)
        }
      })
    })
    mocks.pendingProtocolInstalls.push({
      requestId: 'request-2',
      servers: [{ ...protocolServers[0], name: 'queued-server' }]
    })
    const user = userEvent.setup()
    try {
      render(<McpServersList />)
      await screen.findByText('first-server')
      const closingDialog = screen.getByRole('dialog')

      await user.click(screen.getByRole('button', { name: 'common.cancel' }))

      expect(closingDialog).toBeInTheDocument()
      expect(closingDialog).toHaveAttribute('data-state', 'closed')
      expect(closingDialog).toHaveTextContent('first-server')
      expect(screen.queryByText('queued-server')).not.toBeInTheDocument()
      expect(await screen.findByText('queued-server')).toBeInTheDocument()
      expect(closingDialog).not.toBeInTheDocument()
    } finally {
      styleSpy.mockRestore()
    }
  })

  it('keeps a new request queued until the current install completes', async () => {
    const user = userEvent.setup()
    let resolveInstall!: (servers: McpServer[]) => void
    const installRequest = new Promise<McpServer[]>((resolve) => {
      resolveInstall = resolve
    })
    const request = mocks.ipcRequest.getMockImplementation()!
    mocks.ipcRequest.mockImplementation((route: string, input?: { requestId: string }) =>
      route === 'mcp.protocol_install.install' ? installRequest : request(route, input)
    )

    const view = render(<McpServersList />)
    expect(await screen.findByText('first-server')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'settings.mcp.install' }))

    mocks.pendingProtocolInstalls = [
      ...mocks.pendingProtocolInstalls,
      {
        requestId: 'request-2',
        servers: [
          {
            name: 'queued-server',
            type: 'stdio',
            command: 'node',
            installSource: 'protocol',
            isActive: false,
            isTrusted: false,
            installedAt: 3
          }
        ]
      }
    ]
    mocks.protocolInstallRequestId = 'request-2'
    view.rerender(<McpServersList />)

    await waitFor(() =>
      expect(
        mocks.ipcRequest.mock.calls.filter(([route]) => route === 'mcp.protocol_install.list_pending')
      ).toHaveLength(2)
    )
    expect(screen.queryByText('queued-server')).not.toBeInTheDocument()

    mocks.pendingProtocolInstalls = mocks.pendingProtocolInstalls.filter(({ requestId }) => requestId !== 'request-1')
    await act(async () => resolveInstall(protocolServers.map((server) => ({ ...server, id: `${server.name}-id` }))))

    expect(await screen.findByText('queued-server')).toBeInTheDocument()
    expect(mocks.navigate).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'common.cancel' }))
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({
        to: '/app/marketplace/mcp/$serverId',
        params: { serverId: 'second-server-id' },
        search: { autoEnable: 'true' }
      })
    )
  })
})

describe('McpServersList platform support', () => {
  it('hides an installed builtin server this machine cannot run', async () => {
    mocks.servers = [
      { id: 'calendar', name: '@cherry/apple-calendar', type: 'stdio', installSource: 'builtin', isActive: true },
      { id: 'user', name: 'User server', type: 'stdio', command: 'node', installSource: 'manual', isActive: true }
    ]
    mocks.ipcRequest.mockImplementation(async (route: string) =>
      route === 'mcp.preset.list_unsupported' ? ['@cherry/apple-calendar'] : []
    )

    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <McpServersList />
      </SWRConfig>
    )

    await waitFor(() => expect(screen.queryByText('@cherry/apple-calendar')).not.toBeInTheDocument())
    expect(screen.getByText('User server')).toBeInTheDocument()
  })
})

describe('MCP JSON transfer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.servers = []
    mocks.ipcRequest.mockResolvedValue([])
    Object.assign(window.api.file, { save: vi.fn() })
  })

  it('keeps the batch open after a conflict and closes it after a successful import', async () => {
    const user = userEvent.setup()
    const conflict = DataApiErrorFactory.create(ErrorCode.CONFLICT, 'Duplicate server')
    mocks.importMcpServers.mockRejectedValueOnce(conflict).mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }])
    render(<McpServersList />)
    await user.click(screen.getByRole('button', { name: 'Add' }))
    await user.click(screen.getByRole('menuitem', { name: 'settings.mcp.addServer.importFrom.json' }))
    await user.click(screen.getByRole('button', { name: 'Import two' }))
    expect(mocks.importMcpServers).toHaveBeenCalledExactlyOnceWith([{ name: 'A' }, { name: 'B' }])
    expect(mocks.importError).toHaveBeenCalledWith(conflict)
    expect(toast.success).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Import two' }))
    expect(screen.queryByRole('button', { name: 'Import two' })).not.toBeInTheDocument()
    expect(toast.success).toHaveBeenCalledOnce()
  })

  it('disables export for builtins only and exports the complete list when search hides every row', async () => {
    const user = userEvent.setup()
    const save = vi.spyOn(window.api.file, 'save').mockResolvedValue(null)
    mocks.servers = [{ id: 'builtin', name: '@cherry/filesystem', type: 'stdio', isActive: true }]
    const view = render(<McpServersList />)
    await user.click(screen.getByRole('button', { name: 'Add' }))
    expect(screen.getByRole('menuitem', { name: 'Export as JSON' })).toHaveAttribute('aria-disabled', 'true')
    await user.keyboard('{Escape}')
    mocks.servers = [{ id: 'user', name: 'User server', type: 'stdio', command: 'node', isActive: false }]
    view.rerender(<McpServersList />)
    await user.click(screen.getByRole('button', { name: 'Search MCP servers' }))
    await user.type(screen.getByRole('searchbox', { name: 'Search MCP servers' }), 'no matching server')
    expect(await screen.findByText('No results')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Add' }))
    expect(screen.getByRole('menuitem', { name: 'Export as JSON' })).not.toHaveAttribute('aria-disabled', 'true')
    await user.click(screen.getByRole('menuitem', { name: 'Export as JSON' }))
    await waitFor(() => expect(save).toHaveBeenCalledOnce())
    expect(save.mock.calls[0][0]).toBe('mcp-servers.json')
    expect(ArrayBuffer.isView(save.mock.calls[0][1])).toBe(true)
    expect(Object.prototype.toString.call(save.mock.calls[0][1])).toBe('[object Uint8Array]')
    expect(JSON.parse(new TextDecoder().decode(save.mock.calls[0][1] as Uint8Array))).toEqual({
      mcpServers: { 'User server': { name: 'User server', type: 'stdio', command: 'node' } }
    })
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('exports servers that share a name and disables a second export while Save is pending', async () => {
    const user = userEvent.setup()
    let resolve!: (path: string | null) => void
    const save = vi.spyOn(window.api.file, 'save').mockReturnValue(
      new Promise((done) => {
        resolve = done
      })
    )
    mocks.servers = [
      { id: 'a', name: 'same', isActive: false },
      { id: 'b', name: 'same', isActive: true }
    ]
    render(<McpServersList />)
    await user.click(screen.getByRole('button', { name: 'Add' }))
    await user.click(screen.getByRole('menuitem', { name: 'Export as JSON' }))
    expect(save).toHaveBeenCalledOnce()
    expect(Object.keys(JSON.parse(new TextDecoder().decode(save.mock.calls[0][1] as Uint8Array)).mcpServers)).toEqual([
      'same',
      'same-2'
    ])
    await user.click(screen.getByRole('button', { name: 'Add' }))
    expect(screen.getByRole('menuitem', { name: 'Export as JSON' })).toHaveAttribute('aria-disabled', 'true')
    await act(async () => resolve(null))
    expect(screen.getByRole('menuitem', { name: 'Export as JSON' })).not.toHaveAttribute('aria-disabled', 'true')
  })

  it('renders plugin-managed MCP servers under a dedicated From Plugins section', async () => {
    mocks.servers = [
      { id: 'user-mcp', name: 'My MCP', type: 'stdio', command: 'npx', isActive: true },
      {
        id: 'plugin-mcp',
        name: 'Bundled MCP',
        type: 'stdio',
        command: 'npx',
        isActive: true,
        sourcePluginId: 'acme-tools'
      }
    ]
    render(<McpServersList />)
    expect(await screen.findByText('extensions.from_plugins_section')).toBeInTheDocument()
  })
})
