import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useSyncExternalStore } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import type { UpdateMcpServerDto } from '@shared/data/api/schemas/mcpServers'
import type { McpServer } from '@shared/data/types/mcpServer'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { mcpErrorCodes } from '@shared/ipc/errors/mcp'

import McpServerCard from '../McpServerCard'

const mocks = vi.hoisted(() => ({
  invalidate: vi.fn(),
  request: vi.fn(),
  update: vi.fn()
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.request }
}))

vi.mock('@renderer/data/hooks/useDataApi', async (importOriginal) => {
  const actual = await importOriginal<object>()
  return {
    ...actual,
    useInvalidateCache: () => mocks.invalidate,
    useMutation: (_method: string, path: string) => ({
      trigger: ({ body }: { body: UpdateMcpServerDto }) => mocks.update(path, body)
    })
  }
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
  beforeEach(() => {
    mocks.request.mockReset()
    mocks.update.mockReset()
  })

  it('reads an active server version without asking the runtime to connect', async () => {
    mocks.request.mockReset().mockResolvedValue('1.2.3')
    const server: McpServer = { id: 'oauth-server', name: 'OAuth', type: 'streamableHttp', isActive: true }

    render(<McpServerCard server={server} onEdit={vi.fn()} />)

    expect(await screen.findByText('1.2.3')).toBeInTheDocument()
    expect(mocks.request).toHaveBeenCalledWith('mcp.server.get_version', { serverId: 'oauth-server', connect: false })
  })

  it.each(['healthy server', 'missing command', 'tools/list rejection'] as const)(
    'manually enables: %s',
    async (scenario) => {
      const serverId = 'stdio-server'
      const message = 'spawn /nonexistent/cherry-bogus-bin ENOENT'
      const missingCommand = scenario === 'missing command'
      const listError = new Error('tools/list rejected')
      const enableWrite = Promise.withResolvers<void>()
      const activeVersion = Promise.withResolvers<string | null>()
      const rows = new Map<string, McpServer>([
        [
          serverId,
          {
            id: serverId,
            name: 'Filesystem',
            type: 'stdio',
            command: missingCommand ? '/nonexistent/cherry-bogus-bin' : 'npx',
            isActive: false
          }
        ]
      ])
      const readServer = vi.fn((id: string) => rows.get(id)!)
      const snapshots = [readServer(serverId).isActive]
      const onEdit = vi.fn()
      const listeners = new Set<() => void>()
      const subscribe = (listener: () => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }
      const CardFromRows = () => {
        const server = useSyncExternalStore(subscribe, () => readServer(serverId))
        return <McpServerCard server={server} onEdit={onEdit} />
      }
      mocks.request.mockImplementation(async (route: string, input: { connect?: boolean }) => {
        if (route === 'mcp.server.get_version') return input.connect ? activeVersion.promise : null
        if (route === 'mcp.server.refresh_tools') {
          if (missingCommand) throw new IpcError(mcpErrorCodes.STDIO_SPAWN_ENOENT, message)
          if (scenario === 'tools/list rejection') throw listError
        }
        return
      })
      mocks.update.mockImplementation(async (path: string, body: UpdateMcpServerDto) => {
        expect(path).toBe(`/mcp-servers/${serverId}`)
        if (body.isActive) await enableWrite.promise
        const updated = { ...rows.get(serverId)!, ...body }
        rows.set(serverId, updated)
        snapshots.push(updated.isActive)
        listeners.forEach((listener) => listener())
      })
      render(<CardFromRows />)

      await userEvent.setup().click(screen.getByRole('switch'))
      expect(mocks.request).not.toHaveBeenCalled()
      await act(async () => enableWrite.resolve())

      const refreshArgs = ['mcp.server.refresh_tools', { serverId }]
      expect(snapshots).toEqual([false, true])
      expect(mocks.request).toHaveBeenCalledWith('mcp.server.get_version', { serverId, connect: true })
      expect(mocks.request).not.toHaveBeenCalledWith(...refreshArgs)
      await act(async () => activeVersion.resolve(missingCommand ? null : '1.2.3'))
      expect(mocks.request).toHaveBeenCalledWith(...refreshArgs)

      if (missingCommand) {
        expect(snapshots).toEqual([false, true, false])
        expect(readServer).toHaveBeenLastCalledWith(serverId)
        expect(screen.getByRole('switch')).not.toBeChecked()
        expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            title: expect.stringContaining('Filesystem'),
            description: message,
            action: { label: 'toast.error.mcp', onClick: onEdit }
          })
        )
        expect(toast.errorFromException).not.toHaveBeenCalled()
      } else {
        expect(snapshots).toEqual([false, true])
        expect(screen.getByRole('switch')).toBeChecked()
        expect(mocks.request).not.toHaveBeenCalledWith('mcp.server.stop', expect.anything())
        expect(toast.warning).not.toHaveBeenCalled()
        if (scenario === 'tools/list rejection') {
          expect(toast.errorFromException).toHaveBeenCalledExactlyOnceWith(listError, {
            category: 'mcp',
            mcpServer: expect.objectContaining({ id: serverId, name: 'Filesystem' })
          })
        } else {
          expect(toast.errorFromException).not.toHaveBeenCalled()
        }
      }
    }
  )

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
