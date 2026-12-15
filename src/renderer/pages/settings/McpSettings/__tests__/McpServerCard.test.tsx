import { act, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useMcpServerMutations } from '@renderer/hooks/useMcpServer'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import type { McpServer } from '@shared/data/types/mcpServer'

import McpServerCard from '../McpServerCard'

const mocks = vi.hoisted(() => ({
  invalidate: vi.fn(),
  request: vi.fn()
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.request }
}))

vi.mock('@renderer/data/hooks/useDataApi', async (importOriginal) => {
  const actual = await importOriginal<object>()
  return { ...actual, useInvalidateCache: () => mocks.invalidate }
})

vi.mock('@renderer/hooks/useMcpRuntimeStatus', () => ({
  useMcpRuntimeStatus: () => ({ state: 'disabled', lastError: undefined })
}))

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<object>()
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key })
  }
})

describe('McpServerCard', () => {
  it('reads an active server version without asking the runtime to connect', async () => {
    mocks.request.mockReset().mockResolvedValue('1.2.3')
    const server: McpServer = { id: 'oauth-server', name: 'OAuth', type: 'streamableHttp', isActive: true }

    render(<McpServerCard server={server} onEdit={vi.fn()} />)

    expect(await screen.findByText('1.2.3')).toBeInTheDocument()
    expect(mocks.request).toHaveBeenCalledWith('mcp.server.get_version', { serverId: 'oauth-server', connect: false })
  })

  it('does not expose a sidebar shortcut action', () => {
    const server: McpServer = {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Filesystem',
      type: 'stdio',
      command: 'npx',
      isActive: false
    }

    render(<McpServerCard server={server} onEdit={vi.fn()} />)

    expect(screen.queryByRole('button', { name: 'launchpad.pin_to_sidebar' })).not.toBeInTheDocument()
  })

  it('deletes a server whose card crashed through the mcp.server.remove IPC channel', async () => {
    mocks.request.mockResolvedValue(undefined)
    mocks.invalidate.mockResolvedValue(undefined)
    // Silence React's console noise for the deliberately crashed card body.
    vi.spyOn(console, 'error').mockImplementation(() => {})

    // A corrupt row (non-string name) crashes the card body; the error fallback
    // is the card's only delete entry point for such a broken server.
    const brokenServer: McpServer = {
      id: 'server-1',
      name: { corrupt: true } as unknown as string,
      type: 'stdio',
      command: 'broken',
      isActive: false
    }

    const user = userEvent.setup()
    render(<McpServerCard server={brokenServer} onEdit={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: /common\.delete/ }))

    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(popup.confirm).toHaveBeenCalled()
    expect(mocks.request).toHaveBeenCalledWith('mcp.server.remove', { serverId: 'server-1' })
    expect(mocks.invalidate).toHaveBeenCalledWith('/mcp-servers')
    expect(toast.error).not.toHaveBeenCalled()
  })
})

describe('McpServerCard activation', () => {
  const server: McpServer = { id: 'server-a', name: 'Tools', type: 'stdio', command: 'node', isActive: false }
  const startupError = new Error('Failed to list tools')

  beforeEach(() => {
    mocks.request.mockReset().mockResolvedValue('1.2.3')
    mocks.invalidate.mockReset().mockResolvedValue(undefined)
  })

  async function start(version: string | null = '1.2.3') {
    const refresh = Promise.withResolvers<void>()
    mocks.request.mockImplementation((channel: string) =>
      channel === 'mcp.server.refresh_tools' ? refresh.promise : Promise.resolve(version)
    )
    const user = userEvent.setup()
    const card = render(<McpServerCard server={server} onEdit={vi.fn()} />)
    await user.click(screen.getByRole('switch'))
    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith('mcp.server.refresh_tools', { serverId: server.id }))
    return { card, refresh }
  }

  function expectStartupError() {
    expect(toast.errorFromException).toHaveBeenCalledWith(startupError, { category: 'mcp', mcpServer: server })
    expect(toast.errorFromException).toHaveBeenCalledTimes(1)
  }

  it.each(['pending', 'deleted', 'failed', 'cache failure', 'same name, different ID'])(
    'handles a list startup failure after navigation when removal is %s',
    async (outcome) => {
      const { card, refresh } = await start()
      card.unmount()
      const target = outcome === 'same name, different ID' ? { ...server, id: 'server-b' } : server
      const { result } = renderHook(() => useMcpServerMutations(target.id))
      const removal = Promise.withResolvers<void>()
      mocks.request.mockReturnValueOnce(removal.promise)
      if (outcome === 'cache failure') mocks.invalidate.mockRejectedValueOnce(new Error('Cache unavailable'))
      const deleting = result.current.removeMcpServer()
      expect(mocks.request).toHaveBeenCalledWith('mcp.server.remove', { serverId: target.id })

      const refreshFirst = outcome === 'pending' || outcome === 'failed'
      if (refreshFirst) {
        await act(async () => refresh.reject(startupError))
        expect.soft(toast.errorFromException).not.toHaveBeenCalled()
      }
      await act(async () => {
        if (outcome === 'failed') {
          const error = new Error('Removal failed')
          removal.reject(error)
          await expect(deleting).rejects.toBe(error)
        } else {
          removal.resolve()
          await deleting
        }
      })
      if (!refreshFirst) await act(async () => refresh.reject(startupError))

      if (outcome === 'cache failure') expect(mocks.invalidate).toHaveBeenCalledWith('/mcp-servers')
      if (outcome === 'failed' || target.id !== server.id) expectStartupError()
      else expect(toast.errorFromException).not.toHaveBeenCalled()
    }
  )

  it.each(['enabled', 'unmounted', 'deletion cancelled', 'version unavailable'])(
    'reports a genuine startup failure without removal (%s)',
    async (scenario) => {
      const { card, refresh } = await start(scenario === 'version unavailable' ? null : '1.2.3')
      if (scenario === 'unmounted' || scenario === 'deletion cancelled') card.unmount()
      if (scenario === 'deletion cancelled') {
        renderHook(() => useMcpServerMutations(server.id))
      }
      await act(async () => refresh.reject(startupError))
      expect(mocks.request).not.toHaveBeenCalledWith('mcp.server.remove', expect.anything())
      expectStartupError()
    }
  )

  it('connects for the version before refreshing tools on successful activation', async () => {
    const { refresh } = await start()
    await act(async () => refresh.resolve())
    expect(mocks.request).toHaveBeenNthCalledWith(1, 'mcp.server.get_version', { serverId: server.id, connect: true })
    expect(screen.getByText('1.2.3')).toBeInTheDocument()
    expect(toast.errorFromException).not.toHaveBeenCalled()
  })

  it('reads the version passively and stops the active server on disable', async () => {
    const user = userEvent.setup()
    render(<McpServerCard server={{ ...server, isActive: true }} onEdit={vi.fn()} />)
    expect(await screen.findByText('1.2.3')).toBeInTheDocument()
    expect(mocks.request).toHaveBeenCalledWith('mcp.server.get_version', { serverId: server.id, connect: false })
    await user.click(screen.getByRole('switch'))
    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith('mcp.server.stop', { serverId: server.id }))
    expect(screen.queryByText('1.2.3')).not.toBeInTheDocument()
    expect(toast.errorFromException).not.toHaveBeenCalled()
  })
})
