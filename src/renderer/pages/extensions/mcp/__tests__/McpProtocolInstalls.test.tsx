import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ProtocolMcpInstallRequest, ProtocolMcpServerInstall } from '@shared/data/types/mcpProtocolInstall'
import type { McpServer } from '@shared/data/types/mcpServer'

import { McpProtocolInstalls } from '../McpProtocolInstalls'

const mocks = vi.hoisted(() => ({
  ipcRequest: vi.fn(),
  navigate: vi.fn(),
  pendingProtocolInstalls: [] as ProtocolMcpInstallRequest[],
  protocolInstallRequestId: 'request-1',
  refetch: vi.fn()
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.ipcRequest }
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate,
  useSearch: () => ({ protocolInstallRequestId: mocks.protocolInstallRequestId })
}))

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<object>()
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string) => key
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

describe('McpProtocolInstalls', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.protocolInstallRequestId = 'request-1'
    mocks.pendingProtocolInstalls = [{ requestId: 'request-1', servers: protocolServers }]
    mocks.ipcRequest.mockImplementation(async (route: string, input?: { requestId: string }) => {
      if (route === 'mcp.protocol_install.list_pending') {
        return mocks.pendingProtocolInstalls
      }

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
    render(<McpProtocolInstalls onInstalled={mocks.refetch} />)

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
    const view = render(<McpProtocolInstalls onInstalled={mocks.refetch} />)

    expect(await screen.findByText('first-server')).toBeInTheDocument()
    view.unmount()
    render(<McpProtocolInstalls onInstalled={mocks.refetch} />)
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
      render(<McpProtocolInstalls onInstalled={mocks.refetch} />)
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

    const view = render(<McpProtocolInstalls onInstalled={mocks.refetch} />)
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
    view.rerender(<McpProtocolInstalls onInstalled={mocks.refetch} />)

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
