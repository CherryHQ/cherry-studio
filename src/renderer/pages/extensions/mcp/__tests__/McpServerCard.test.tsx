import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import type { McpServer } from '@shared/data/types/mcpServer'

import McpServerCard from '../McpServerCard'

const mocks = vi.hoisted(() => ({
  invalidate: vi.fn(),
  request: vi.fn(),
  runtimeStatus: { state: 'disabled', lastCheckedAt: 0, lastError: undefined } as {
    state: 'disabled' | 'connecting' | 'connected' | 'error'
    lastCheckedAt?: number
    lastError?: string
    authRequired?: boolean
  }
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.request }
}))

vi.mock('@renderer/data/hooks/useDataApi', async (importOriginal) => {
  const actual = await importOriginal<object>()
  return { ...actual, useInvalidateCache: () => mocks.invalidate }
})

vi.mock('@renderer/hooks/useMcpRuntimeStatus', () => ({
  useMcpRuntimeStatus: () => mocks.runtimeStatus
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
    mocks.runtimeStatus = { state: 'disabled', lastError: undefined }
    mocks.request.mockReset().mockResolvedValue('1.2.3')
    const server: McpServer = { id: 'oauth-server', name: 'OAuth', type: 'streamableHttp', isActive: true }

    render(<McpServerCard server={server} onEdit={vi.fn()} />)

    expect(await screen.findByText(/\b1\.2\.3$/)).toBeInTheDocument()
    expect(mocks.request).toHaveBeenCalledWith('mcp.server.get_version', { serverId: 'oauth-server', connect: false })
  })

  it('refreshes the displayed version when runtimeStatus.lastCheckedAt advances after a restart', async () => {
    mocks.runtimeStatus = { state: 'connected', lastCheckedAt: 100, lastError: undefined }
    mocks.request.mockReset().mockResolvedValueOnce('1.0.0').mockResolvedValueOnce('1.1.0')
    const server: McpServer = { id: 'plugin-server', name: 'Plugin', type: 'stdio', isActive: true }

    const { rerender } = render(<McpServerCard server={server} onEdit={vi.fn()} />)
    expect(await screen.findByText(/\b1\.0\.0$/)).toBeInTheDocument()

    mocks.runtimeStatus = { state: 'connected', lastCheckedAt: 200, lastError: undefined }
    rerender(<McpServerCard server={server} onEdit={vi.fn()} />)
    expect(await screen.findByText(/\b1\.1\.0$/)).toBeInTheDocument()
  })

  it('renders an explicit Sign in button when authRequired is set without triggering row navigation', async () => {
    mocks.runtimeStatus = { state: 'error', lastError: 'OAuth required', authRequired: true }
    mocks.request.mockReset().mockResolvedValue(undefined)
    const onEdit = vi.fn()
    const server: McpServer = { id: 'oauth-server', name: 'OAuth', type: 'streamableHttp', isActive: true }
    const user = userEvent.setup()

    render(<McpServerCard server={server} onEdit={onEdit} />)

    const signInButton = await screen.findByRole('button', { name: 'settings.mcp.oauth.signIn' })
    await user.click(signInButton)

    expect(onEdit).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith('mcp.server.authorize', { serverId: 'oauth-server' })
    )
    mocks.runtimeStatus = { state: 'disabled', lastError: undefined }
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

  it('requires explicit trust confirmation before activating an untrusted manually imported server', async () => {
    mocks.request.mockReset()
    vi.mocked(popup.confirm).mockReset().mockResolvedValue(false)
    const untrustedManualServer: McpServer = {
      id: 'manual-untrusted-card',
      name: 'Imported MCP',
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'untrusted-server'],
      installSource: 'manual',
      isActive: false,
      isTrusted: false
    }

    const user = userEvent.setup()
    render(<McpServerCard server={untrustedManualServer} onEdit={vi.fn()} />)

    await user.click(screen.getByRole('switch'))

    await waitFor(() => expect(popup.confirm).toHaveBeenCalledTimes(1))
    expect(popup.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'settings.mcp.importTrustWarning.title',
        okText: 'settings.mcp.importTrustWarning.confirm',
        okButtonProps: { danger: true }
      })
    )
    expect(mocks.request).not.toHaveBeenCalledWith('mcp.server.refresh_tools', expect.anything())
  })
})
