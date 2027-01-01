import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'
import type { McpServer } from '@shared/data/types/mcpServer'

import McpServerCard from '../McpServerCard'

const mocks = vi.hoisted(() => ({
  invalidate: vi.fn(),
  navigate: vi.fn(),
  request: vi.fn(),
  runtimeStatus: { state: 'disabled', lastCheckedAt: 0, lastError: undefined } as {
    state: 'disabled' | 'connecting' | 'connected' | 'error'
    lastCheckedAt?: number
    lastError?: string
    authRequired?: boolean
  }
}))

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mocks.navigate }))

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

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())
vi.mock('@renderer/services/website', () => ({ openExternalWebsite: vi.fn() }))

describe('McpServerCard', () => {
  beforeEach(async () => {
    await i18next.changeLanguage('en-us')
    mocks.navigate.mockReset()
  })

  it('keeps the child switch disabled until its parent plugin is enabled', () => {
    const server: McpServer = {
      id: 'managed',
      name: 'Managed',
      type: 'stdio',
      isActive: false,
      installSource: 'plugin',
      sourcePluginId: 'acme-tools',
      sourcePluginEnabled: false
    }
    const view = render(<McpServerCard server={server} />)
    expect(screen.getByRole('switch', { name: 'Managed' })).toBeDisabled()
    view.rerender(<McpServerCard server={{ ...server, sourcePluginEnabled: true }} />)
    expect(screen.getByRole('switch', { name: 'Managed' })).toBeEnabled()
  })

  it('opens the server page from the row and the provider website from its menu', async () => {
    const user = userEvent.setup()
    const server: McpServer = {
      id: 'provider-server',
      name: 'Example',
      type: 'streamableHttp',
      isActive: false,
      providerUrl: 'https://example.com/servers/example'
    }

    render(<McpServerCard server={server} />)
    await user.click(screen.getByRole('button', { name: 'More: Example' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Open website' }))
    expect(openExternalWebsite).toHaveBeenCalledWith(server.providerUrl)
    expect(mocks.navigate).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: /^Example/ }))
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/app/marketplace/mcp/$serverId',
      params: { serverId: 'provider-server' }
    })
  })

  it('says when an enabled server failed and why', async () => {
    const user = userEvent.setup()
    mocks.runtimeStatus = { state: 'error', lastError: 'spawn npx ENOENT' }
    render(<McpServerCard server={{ id: 'broken', name: 'Broken', type: 'stdio', isActive: true }} />)
    await user.hover(screen.getByText('Error'))
    expect(await screen.findByRole('tooltip')).toHaveTextContent('spawn npx ENOENT')
    mocks.runtimeStatus = { state: 'disabled', lastError: undefined }
  })

  it('renders an explicit Sign in button when authRequired is set without triggering row navigation', async () => {
    mocks.runtimeStatus = { state: 'error', lastError: 'OAuth required', authRequired: true }
    mocks.request.mockReset().mockResolvedValue(undefined)
    const server: McpServer = { id: 'oauth-server', name: 'OAuth', type: 'streamableHttp', isActive: true }
    const user = userEvent.setup()

    render(<McpServerCard server={server} />)

    const signInButton = await screen.findByRole('button', { name: 'Sign in' })
    await user.click(signInButton)

    expect(mocks.navigate).not.toHaveBeenCalled()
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

    render(<McpServerCard server={server} />)

    expect(screen.queryByRole('button', { name: 'Add to Sidebar' })).not.toBeInTheDocument()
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
    render(<McpServerCard server={brokenServer} />)

    await user.click(screen.getByRole('button', { name: /Delete/ }))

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
    render(<McpServerCard server={untrustedManualServer} />)

    await user.click(screen.getByRole('switch'))

    await waitFor(() => expect(popup.confirm).toHaveBeenCalledTimes(1))
    expect(popup.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Trust and connect imported MCP?',
        okText: 'Trust and Connect',
        okButtonProps: { danger: true }
      })
    )
    expect(mocks.request).not.toHaveBeenCalledWith('mcp.server.refresh_tools', expect.anything())
  })
})
