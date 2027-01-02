import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { McpServerLogEntry } from '@cherrystudio/protocol/domain/mcp'
import type * as CherryStudioUi from '@cherrystudio/ui'
import type { McpServer } from '@shared/data/types/mcpServer'

import McpSettings from '../McpSettings'
import { formatMcpLogs } from '../utils'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

const mockUseMcpServer = vi.hoisted(() => vi.fn())
const mocks = vi.hoisted(() => ({
  extensions: vi.fn(),
  confirm: vi.fn(),
  popupError: vi.fn(),
  invalidate: vi.fn(),
  navigate: vi.fn(),
  on: vi.fn<
    (
      event: string,
      callback: (
        payload: (McpServerLogEntry & { serverId: string }) | { serverId: string; kind: 'prompts' | 'resources' }
      ) => void
    ) => () => void
  >(() => vi.fn()),
  request: vi.fn(),
  runtimeStatus: { state: 'disabled', lastCheckedAt: 0, lastError: undefined } as {
    state: 'disabled' | 'connecting' | 'connected' | 'error'
    lastCheckedAt?: number
    lastError?: string
    authorizing?: boolean
    authorizationUrl?: string
    browserOpenFailed?: boolean
    authRequired?: boolean
  },
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  updateMcpServer: vi.fn()
}))

let currentServer: McpServer
let currentSearch: { autoEnable?: 'true' }

vi.mock('@renderer/components/extensions/ExtensionsContext', () => ({
  useOptionalExtensionsContext: mocks.extensions
}))

// Keep the real useMcpServerMutations so the delete tests exercise the actual
// remove flow (IPC channel + cache invalidation), not a stand-in.
vi.mock('@renderer/hooks/useMcpServer', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useMcpServer: mockUseMcpServer
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate,
  useParams: () => ({ serverId: currentServer.id }),
  useSearch: () => currentSearch
}))

vi.mock('@renderer/services/popup', () => ({
  popup: {
    confirm: mocks.confirm,
    error: mocks.popupError
  }
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    on: mocks.on,
    request: mocks.request
  }
}))

vi.mock('@renderer/data/hooks/useCache', () => ({ useSharedCacheValue: () => undefined }))
vi.mock('@renderer/data/hooks/useDataApi', async (importOriginal) => {
  const actual = await importOriginal<object>()
  return { ...actual, useInvalidateCache: () => mocks.invalidate }
})
vi.mock('@renderer/services/toast', () => ({
  toast: {
    success: mocks.toastSuccess,
    errorFromException: mocks.toastError,
    error: mocks.toastError
  }
}))
vi.mock('@renderer/hooks/useMcpRuntimeStatus', () => ({
  useMcpRuntimeStatus: () => mocks.runtimeStatus
}))
vi.mock('@renderer/hooks/useTheme', () => ({ useTheme: () => ({ theme: 'light' }) }))

vi.mock('@renderer/components/CollapsibleSearchBar', () => ({ default: () => null }))

vi.mock('@renderer/components/SettingsPrimitives', () => ({
  SettingContainer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SettingDivider: () => <hr />,
  SettingTitle: ({ children }: { children: ReactNode }) => <div>{children}</div>
}))
vi.mock('../McpDescription', () => ({ default: () => null }))
vi.mock('../McpResource', () => ({
  default: ({ resources }: { resources: Array<{ name: string }> }) => (
    <div>
      {resources.map((resource) => (
        <span key={resource.name}>{resource.name}</span>
      ))}
    </div>
  )
}))
vi.mock('../McpTool', () => ({ default: () => null }))

vi.mock('@renderer/components/mcp/McpServerFields', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    McpEndpointField: () => null,
    McpRuntimeFields: ({
      form
    }: {
      form: { register: (name: 'timeout', opts?: { setValueAs?: (v: unknown) => unknown }) => Record<string, unknown> }
    }) => (
      <label>
        Timeout
        <input
          type="number"
          {...form.register('timeout', {
            setValueAs: (v: unknown) => (v === '' || v == null ? undefined : Number(v))
          })}
        />
      </label>
    ),
    McpTransportFields: () => null
  }
})

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<object>()
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, fallback?: unknown) => {
        if (key === 'settings.mcp.name') return 'Server name'
        if (key === 'settings.mcp.managedByPluginDescription' && typeof fallback === 'object') {
          return i18n.t(key, { ...fallback, lng: 'en-us' })
        }
        return typeof fallback === 'string' ? fallback : key
      }
    })
  }
})

describe('McpSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.extensions.mockReturnValue(null)
    currentServer = {
      id: 'protocol-server-id',
      name: 'protocol-server',
      type: 'stdio',
      command: 'printf',
      args: ['deeplink-test'],
      installSource: 'protocol',
      isActive: false,
      isTrusted: false
    }
    currentSearch = { autoEnable: 'true' }
    mocks.confirm.mockResolvedValue(false)
    mocks.invalidate.mockResolvedValue(undefined)
    mocks.updateMcpServer.mockImplementation(async ({ body }) => ({ ...currentServer, ...body }))
    mocks.runtimeStatus = { state: 'connected', lastError: undefined }
    mockUseMcpServer.mockImplementation(() => ({
      server: currentServer,
      isLoading: false,
      updateMcpServer: mocks.updateMcpServer
    }))
  })

  it('consumes protocol auto-enable and shows the run confirmation once without enabling when canceled', async () => {
    render(<McpSettings />)

    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1))

    expect(mocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'settings.mcp.protocolInstallWarning.title' })
    )
    expect(mocks.confirm.mock.calls[0][0].content).toMatchObject({ props: { server: currentServer } })
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/app/marketplace/mcp/$serverId',
      params: { serverId: currentServer.id },
      search: {},
      replace: true
    })
    expect(mocks.updateMcpServer).not.toHaveBeenCalled()
  })

  it('preserves edits for the same server ID and loads defaults for a different server ID', async () => {
    currentSearch = {}
    currentServer = {
      id: 'server-a',
      name: 'Server A',
      type: 'stdio',
      command: 'server-a',
      isActive: false
    }
    const user = userEvent.setup()
    const { rerender } = render(<McpSettings />)
    const nameInput = screen.getByRole('textbox', { name: 'Server name' })

    await user.clear(nameInput)
    await user.type(nameInput, 'Unsaved server name')

    currentServer = { ...currentServer, name: 'Refetched Server A' }
    rerender(<McpSettings />)

    expect(screen.getByRole('textbox', { name: 'Server name' })).toHaveValue('Unsaved server name')

    currentServer = {
      id: 'server-b',
      name: 'Server B',
      type: 'stdio',
      command: 'server-b',
      isActive: false
    }
    rerender(<McpSettings />)

    expect(screen.getByRole('textbox', { name: 'Server name' })).toHaveValue('Server B')
  })

  it('renders selectable MCP logs and copies them to the clipboard', async () => {
    currentSearch = {}
    currentServer = {
      id: 'server-a',
      name: 'Server A',
      type: 'stdio',
      command: 'server-a',
      isActive: true
    }
    const logs: McpServerLogEntry[] = [
      { timestamp: 1700000000000, level: 'info', message: 'Server started' },
      { timestamp: 1700000001000, level: 'error', message: 'Connection failed', data: { detail: 'timeout' } }
    ]
    const clipboardWriteText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)

    mocks.request.mockImplementation((channel: string) => {
      if (channel === 'mcp.server.get_logs') return Promise.resolve(logs)
      if (channel === 'mcp.server.get_version') return Promise.resolve('1.0.0')
      return Promise.resolve([])
    })

    const user = userEvent.setup()
    const { container } = render(<McpSettings />)

    expect(mocks.on).not.toHaveBeenCalledWith('mcp.server.log', expect.any(Function))
    expect(mocks.request).not.toHaveBeenCalledWith('mcp.server.get_logs', expect.anything())

    await user.click(screen.getByRole('radio', { name: 'Logs' }))

    expect(mocks.on).toHaveBeenCalledWith('mcp.server.log', expect.any(Function))
    expect(await screen.findByText('Server started')).toBeInTheDocument()
    expect(screen.getByText('Connection failed')).toBeInTheDocument()

    const liveLog = {
      serverId: currentServer.id,
      timestamp: 1700000002000,
      level: 'info' as const,
      message: 'Live log'
    }
    const logListener = mocks.on.mock.calls.find(([event]) => event === 'mcp.server.log')?.[1]
    act(() => {
      logListener?.(liveLog)
    })
    expect(screen.getByText('Live log')).toBeInTheDocument()

    // `.selectable` is the maintained contract that opts the log list out of the
    // global `user-select: none` (src/renderer/assets/styles/index.css).
    expect(container.querySelector('.selectable')).not.toBeNull()

    await user.click(screen.getByRole('button', { name: 'Copy logs' }))
    expect(clipboardWriteText).toHaveBeenCalledWith(formatMcpLogs([...logs, liveLog]))
  })

  it('places server instructions immediately after resources', () => {
    currentSearch = {}
    currentServer = { ...currentServer, isActive: true }
    render(<McpSettings />)

    const tabs = screen.getAllByRole('radio')
    const resources = screen.getByRole('radio', { name: 'settings.mcp.tabs.resources' })
    const instructions = screen.getByRole('radio', { name: 'settings.mcp.instructions.title' })
    expect(tabs.indexOf(instructions)).toBe(tabs.indexOf(resources) + 1)
  })

  it('defers tools/prompts/resources fetches until the matching tab is first opened', async () => {
    currentSearch = {}
    currentServer = {
      id: 'server-a',
      name: 'Server A',
      type: 'stdio',
      command: 'server-a',
      isActive: true
    }

    mocks.request.mockImplementation((channel: string) => {
      if (channel === 'mcp.server.get_version') return Promise.resolve('1.0.0')
      if (channel === 'mcp.server.list_prompts') return Promise.resolve([])
      if (channel === 'mcp.server.list_resources') return Promise.resolve([])
      return Promise.resolve([])
    })

    const user = userEvent.setup()
    render(<McpSettings />)

    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith('mcp.server.get_version', {
        serverId: currentServer.id,
        connect: false
      })
    )
    expect(mocks.request).not.toHaveBeenCalledWith('mcp.server.refresh_tools', expect.anything())
    expect(mocks.request).not.toHaveBeenCalledWith('mcp.server.list_prompts', expect.anything())
    expect(mocks.request).not.toHaveBeenCalledWith('mcp.server.list_resources', expect.anything())

    await user.click(screen.getByRole('radio', { name: 'settings.mcp.tabs.tools' }))
    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith('mcp.server.refresh_tools', { serverId: currentServer.id })
    )
    expect(mocks.request).not.toHaveBeenCalledWith('mcp.server.list_prompts', expect.anything())
    expect(mocks.request).not.toHaveBeenCalledWith('mcp.server.list_resources', expect.anything())

    await user.click(screen.getByRole('radio', { name: 'settings.mcp.tabs.prompts' }))
    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith('mcp.server.list_prompts', { serverId: currentServer.id })
    )
    expect(mocks.request).not.toHaveBeenCalledWith('mcp.server.list_resources', expect.anything())

    await user.click(screen.getByRole('radio', { name: 'settings.mcp.tabs.resources' }))
    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith('mcp.server.list_resources', { serverId: currentServer.id })
    )

    mocks.request.mockClear()
    await user.click(screen.getByRole('radio', { name: 'settings.mcp.tabs.tools' }))
    await user.click(screen.getByRole('radio', { name: 'settings.mcp.tabs.prompts' }))
    await user.click(screen.getByRole('radio', { name: 'settings.mcp.tabs.resources' }))

    expect(mocks.request).not.toHaveBeenCalledWith('mcp.server.refresh_tools', expect.anything())
    expect(mocks.request).not.toHaveBeenCalledWith('mcp.server.list_prompts', expect.anything())
    expect(mocks.request).not.toHaveBeenCalledWith('mcp.server.list_resources', expect.anything())
  })

  it('retries a capability tab fetch after the first IPC call fails', async () => {
    currentSearch = {}
    currentServer = {
      id: 'server-a',
      name: 'Server A',
      type: 'stdio',
      command: 'server-a',
      isActive: true
    }

    mocks.request.mockImplementation((channel: string) => {
      if (channel === 'mcp.server.get_version') return Promise.resolve('1.0.0')
      if (channel === 'mcp.server.refresh_tools') return Promise.reject(new Error('unreachable'))
      return Promise.resolve([])
    })

    const user = userEvent.setup()
    render(<McpSettings />)

    await user.click(screen.getByRole('radio', { name: 'settings.mcp.tabs.tools' }))
    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith('mcp.server.refresh_tools', { serverId: currentServer.id })
    )

    mocks.request.mockClear()
    mocks.request.mockImplementation((channel: string) => {
      if (channel === 'mcp.server.get_version') return Promise.resolve('1.0.0')
      if (channel === 'mcp.server.refresh_tools') return Promise.resolve([])
      return Promise.resolve([])
    })

    await user.click(screen.getByRole('radio', { name: 'Logs' }))
    await user.click(screen.getByRole('radio', { name: 'settings.mcp.tabs.tools' }))

    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith('mcp.server.refresh_tools', { serverId: currentServer.id })
    )
  })

  it.each(['deleted', 'pending', 'failed', 'cancelled'])(
    'handles startup failure when removal is %s',
    async (outcome) => {
      currentSearch = {}
      currentServer = { id: 'server-a', name: 'Server A', type: 'stdio', command: 'server-a', isActive: false }
      const startup = Promise.withResolvers<void>()
      const removal = Promise.withResolvers<void>()
      mocks.confirm.mockResolvedValue(outcome !== 'cancelled')
      mocks.request.mockImplementation((channel: string) => {
        if (channel === 'mcp.server.refresh_tools') return startup.promise
        if (channel === 'mcp.server.remove') return removal.promise
        return Promise.resolve([])
      })

      const user = userEvent.setup()
      render(<McpSettings />)
      await user.click(screen.getByRole('switch'))
      await waitFor(() =>
        expect(mocks.request).toHaveBeenCalledWith('mcp.server.refresh_tools', { serverId: 'server-a' })
      )
      await user.click(screen.getByRole('button', { name: /common\.delete/ }))
      if (outcome === 'deleted') await act(async () => removal.resolve())
      await act(async () => startup.reject(new Error('Invalid result for tools/list: missing required resultType')))

      if (outcome === 'pending' || outcome === 'failed') {
        expect(mocks.popupError).not.toHaveBeenCalled()
        await act(async () => {
          if (outcome === 'pending') removal.resolve()
          else removal.reject(new Error('close failed'))
        })
      }
      if (outcome === 'cancelled' || outcome === 'failed') {
        expect(mocks.popupError).toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.mcp.startError' }))
        expect(mocks.navigate).not.toHaveBeenCalled()
      } else {
        expect(mocks.navigate).toHaveBeenCalledWith({ to: '/app/marketplace/mcp' })
        expect(mocks.popupError).not.toHaveBeenCalled()
      }
    }
  )

  it('deletes via the mcp.server.remove IPC channel, refreshes the cache, and navigates back', async () => {
    currentSearch = {}
    currentServer = { id: 'server-a', name: 'Server A', type: 'stdio', command: 'server-a', isActive: false }
    mocks.confirm.mockResolvedValue(true)
    mocks.request.mockResolvedValue(undefined)

    const user = userEvent.setup()
    render(<McpSettings />)
    await user.click(screen.getByRole('button', { name: /common\.delete/ }))

    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith({ to: '/app/marketplace/mcp' }))
    expect(mocks.request).toHaveBeenCalledWith('mcp.server.remove', { serverId: 'server-a' })
    expect(mocks.invalidate).toHaveBeenCalledWith('/mcp-servers')
    expect(mocks.toastSuccess).toHaveBeenCalled()
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('surfaces an IPC removal failure without refreshing, reporting success, or navigating', async () => {
    currentSearch = {}
    currentServer = { id: 'server-a', name: 'Server A', type: 'stdio', command: 'server-a', isActive: false }
    mocks.confirm.mockResolvedValue(true)
    mocks.request.mockImplementation((channel: string) =>
      channel === 'mcp.server.remove' ? Promise.reject(new Error('close failed')) : Promise.resolve([])
    )

    const user = userEvent.setup()
    render(<McpSettings />)
    await user.click(screen.getByRole('button', { name: /common\.delete/ }))

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled())
    expect(mocks.invalidate).not.toHaveBeenCalled()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it('does not report a committed delete as failed when the cache refresh rejects', async () => {
    currentSearch = {}
    currentServer = { id: 'server-a', name: 'Server A', type: 'stdio', command: 'server-a', isActive: false }
    mocks.confirm.mockResolvedValue(true)
    mocks.request.mockResolvedValue(undefined)
    mocks.invalidate.mockRejectedValue(new Error('refetch failed'))

    const user = userEvent.setup()
    render(<McpSettings />)
    await user.click(screen.getByRole('button', { name: /common\.delete/ }))

    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith({ to: '/app/marketplace/mcp' }))
    expect(mocks.toastSuccess).toHaveBeenCalled()
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('disables activation while the parent plugin is off and unlocks it after the parent is enabled', async () => {
    currentSearch = {}
    currentServer = {
      id: 'managed',
      name: 'Managed',
      type: 'stdio',
      command: 'node',
      installSource: 'plugin',
      sourcePluginId: 'acme-tools',
      sourcePluginEnabled: false,
      isActive: false
    }
    const user = userEvent.setup()
    const view = render(<McpSettings />)
    const toggle = screen.getByRole('switch')
    expect(toggle).toBeDisabled()
    await user.click(toggle)
    expect(mocks.updateMcpServer).not.toHaveBeenCalled()
    currentServer = { ...currentServer, sourcePluginEnabled: true }
    view.rerender(<McpSettings />)
    expect(toggle).toBeEnabled()
    await user.click(toggle)
    await waitFor(() => expect(mocks.updateMcpServer).toHaveBeenCalledWith({ body: { isActive: true } }))
  })

  it('does not start a managed server if the parent still gates activation after PATCH', async () => {
    currentSearch = {}
    currentServer = {
      id: 'managed',
      name: 'Managed',
      type: 'stdio',
      command: 'node',
      installSource: 'plugin',
      sourcePluginId: 'acme-tools',
      isActive: false
    }
    mocks.updateMcpServer.mockResolvedValue(currentServer)
    const user = userEvent.setup()
    render(<McpSettings />)
    await user.click(screen.getByRole('switch'))
    await waitFor(() => expect(mocks.updateMcpServer).toHaveBeenCalledWith({ body: { isActive: true } }))
    expect(mocks.request).not.toHaveBeenCalledWith('mcp.server.refresh_tools', { serverId: currentServer.id })
    expect(mocks.popupError).not.toHaveBeenCalled()
  })

  it.each([
    { extraServers: [], label: 'GitHub' },
    {
      extraServers: [{ key: 'issues', installedServerId: 'another', type: 'inMemory', name: 'cherry.github / issues' }],
      label: 'GitHub / review'
    }
  ])('shows $label when the catalog arrives without renaming the hosted server', ({ extraServers, label }) => {
    currentSearch = {}
    currentServer = {
      id: 'hosted',
      name: 'cherry.github / review',
      type: 'inMemory',
      installSource: 'plugin',
      sourcePluginId: 'cherry.github',
      isActive: false
    }
    const { rerender } = render(<McpSettings />)
    expect(screen.getByText(/managed by plugin "cherry.github"/)).toBeVisible()
    mocks.extensions.mockReturnValue({
      pluginsCatalog: [
        {
          id: 'cherry.github',
          display: { displayName: 'GitHub' },
          official: {},
          mcpServers: [
            { key: 'review', installedServerId: currentServer.id, type: 'inMemory', name: currentServer.name },
            ...extraServers
          ]
        }
      ]
    })
    rerender(<McpSettings />)
    expect(screen.getByText(label)).toBeVisible()
    expect(screen.getByText(/managed by plugin "GitHub"/)).toBeVisible()
    expect(screen.getByRole('textbox', { name: 'Server name' })).toHaveValue(label)
    expect(currentServer.name).toBe('cherry.github / review')
    expect(mocks.updateMcpServer).not.toHaveBeenCalled()
  })

  it('locks package-managed fields, hides delete, saves runtime fields only, and links to plugin details', async () => {
    currentSearch = {}
    currentServer = {
      id: 'plugin-mcp-1',
      name: 'Plugin MCP',
      type: 'stdio',
      command: 'node',
      args: ['server.js'],
      installSource: 'plugin',
      sourcePluginId: 'acme-tools',
      timeout: 60,
      longRunning: false,
      isActive: false
    }
    mocks.updateMcpServer.mockResolvedValue(currentServer)

    const user = userEvent.setup()
    render(<McpSettings />)

    expect(screen.getByText('settings.mcp.managedByPluginTitle')).toBeInTheDocument()
    const name = screen.getByRole('textbox', { name: 'Server name' })
    expect(name).toBeDisabled()
    expect(name).toHaveValue(currentServer.name)
    expect(screen.queryByRole('button', { name: /common\.delete/ })).not.toBeInTheDocument()

    const timeoutInput = screen.getByLabelText('Timeout')
    expect(timeoutInput).not.toBeDisabled()
    await user.clear(timeoutInput)
    await user.type(timeoutInput, '120')
    await user.click(screen.getByRole('button', { name: /common\.save/ }))

    await waitFor(() =>
      expect(mocks.updateMcpServer).toHaveBeenCalledWith({
        body: {
          timeout: 120,
          longRunning: false
        }
      })
    )

    await user.click(screen.getAllByRole('button', { name: 'settings.mcp.manageInPlugins' })[0])
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/app/marketplace/plugins/$pluginId',
      params: { pluginId: 'acme-tools' }
    })
  })

  it('shows Sign in required badge and explicit Sign in trigger invoking mcp.server.authorize when authRequired is set', async () => {
    currentSearch = {}
    currentServer = {
      id: 'oauth-server',
      name: 'OAuth MCP',
      type: 'streamableHttp',
      baseUrl: 'https://mcp.example.com',
      isActive: true
    }
    mocks.runtimeStatus = { state: 'error', lastError: 'Sign in required', authRequired: true }
    mocks.request.mockResolvedValue(null)

    const user = userEvent.setup()
    render(<McpSettings />)

    expect(await screen.findByText('settings.mcp.runtimeStatus.authRequired')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'common.retry' })).not.toBeInTheDocument()
    expect(mocks.request).toHaveBeenCalledWith('mcp.server.get_version', {
      serverId: 'oauth-server',
      connect: false
    })

    await user.click(screen.getByRole('button', { name: 'settings.mcp.oauth.signIn' }))
    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith('mcp.server.authorize', { serverId: 'oauth-server' })
    )
  })

  it.each(['prompts', 'resources'] as const)(
    'clears unavailable %s, ignores late responses and reloads after Retry',
    async (kind) => {
      currentSearch = {}
      currentServer = { ...currentServer, isActive: true }
      mocks.runtimeStatus = { state: 'connected', lastCheckedAt: 100 }
      const oldEntry = {
        id: 'old',
        name: 'old_catalog_entry',
        uri: 'res://old',
        serverId: currentServer.id,
        serverName: currentServer.name
      }
      const newEntry = { ...oldEntry, id: 'new', name: 'new_catalog_entry', uri: 'res://new' }
      const late = Promise.withResolvers<Array<typeof oldEntry>>()
      let response: Array<typeof oldEntry> | Promise<Array<typeof oldEntry>> = [oldEntry]
      mocks.request.mockImplementation((channel: string) => {
        if (channel === `mcp.server.list_${kind}`) return Promise.resolve(response)
        if (channel === 'mcp.server.list_resource_templates' && kind === 'resources') {
          return Promise.resolve(response).then((entries) =>
            entries.map((entry) => ({ ...entry, name: `${entry.name}_template`, uriTemplate: `${entry.uri}/{id}` }))
          )
        }
        if (channel === 'mcp.server.get_version') return Promise.resolve('1.0.0')
        if (channel === 'mcp.server.restart') {
          const listener = mocks.on.mock.calls.find(([event]) => event === 'mcp.catalog.changed')?.[1]
          listener?.({ serverId: currentServer.id, kind })
          mocks.runtimeStatus = { state: 'connected', lastCheckedAt: 400 }
          return Promise.resolve()
        }
        return Promise.resolve([])
      })
      const user = userEvent.setup()
      const { rerender } = render(<McpSettings />)
      await user.click(screen.getByRole('radio', { name: `settings.mcp.tabs.${kind}` }))
      expect(await screen.findByText(oldEntry.name)).toBeInTheDocument()
      expect(screen.getByRole('radio', { name: `settings.mcp.tabs.${kind} (1)` })).toBeInTheDocument()
      if (kind === 'prompts') {
        await user.click(screen.getByRole('button', { name: oldEntry.name }))
        expect(screen.getByText('settings.mcp.prompts.availablePrompts')).toBeInTheDocument()
      }
      response = late.promise
      const listener = mocks.on.mock.calls.find(([event]) => event === 'mcp.catalog.changed')?.[1]
      await act(async () => listener?.({ serverId: currentServer.id, kind }))
      mocks.runtimeStatus = { state: 'connecting', lastCheckedAt: 150 }
      rerender(<McpSettings />)
      expect(screen.getByText(oldEntry.name)).toBeInTheDocument()
      mocks.runtimeStatus = { state: 'error', lastCheckedAt: 200, lastError: 'restart failed' }
      rerender(<McpSettings />)
      expect(screen.getByText('Error')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'common.retry' })).toBeInTheDocument()
      expect(screen.queryByText(oldEntry.name)).not.toBeInTheDocument()
      if (kind === 'resources') expect(screen.queryByText(`${oldEntry.name}_template`)).not.toBeInTheDocument()
      expect(screen.getByRole('radio', { name: `settings.mcp.tabs.${kind}` })).toBeInTheDocument()
      await act(async () => late.resolve([oldEntry]))
      expect(screen.queryByText(oldEntry.name)).not.toBeInTheDocument()
      if (kind === 'resources') expect(screen.queryByText(`${oldEntry.name}_template`)).not.toBeInTheDocument()
      await user.click(screen.getByRole('radio', { name: 'Logs' }))
      response = [oldEntry]
      await user.click(screen.getByRole('radio', { name: `settings.mcp.tabs.${kind}` }))
      await act(async () => listener?.({ serverId: currentServer.id, kind }))
      expect(screen.queryByText(oldEntry.name)).not.toBeInTheDocument()
      if (kind === 'resources') expect(screen.queryByText(`${oldEntry.name}_template`)).not.toBeInTheDocument()
      response = [newEntry]
      await user.click(screen.getByRole('button', { name: 'common.retry' }))
      rerender(<McpSettings />)
      expect(await screen.findByText(newEntry.name)).toBeInTheDocument()
      if (kind === 'resources') expect(await screen.findByText(`${newEntry.name}_template`)).toBeInTheDocument()
      expect(screen.queryByText(oldEntry.name)).not.toBeInTheDocument()
      if (kind === 'resources') expect(screen.queryByText(`${oldEntry.name}_template`)).not.toBeInTheDocument()
    }
  )

  it('does not read catalogs from the provisional connected state while Retry is pending', async () => {
    currentSearch = {}
    currentServer = { ...currentServer, isActive: true }
    mocks.runtimeStatus = { state: 'connected' }
    const restart = Promise.withResolvers<void>()
    const entry = { id: 'old', name: 'Old prompt', serverId: currentServer.id, serverName: currentServer.name }
    mocks.request.mockImplementation((channel: string) => {
      if (channel === 'mcp.server.list_prompts') return Promise.resolve([entry])
      if (channel === 'mcp.server.restart') return restart.promise
      if (channel === 'mcp.server.get_version') return Promise.resolve('1.0.0')
      return Promise.resolve([])
    })
    const user = userEvent.setup()
    const view = render(<McpSettings />)
    await user.click(screen.getByRole('radio', { name: 'settings.mcp.tabs.prompts' }))
    expect(await screen.findByText(entry.name)).toBeInTheDocument()
    mocks.runtimeStatus = { state: 'error', lastError: 'Restart failed' }
    view.rerender(<McpSettings />)
    await user.click(screen.getByRole('button', { name: 'common.retry' }))
    expect(screen.getByRole('button', { name: 'common.retry' })).toBeDisabled()
    mocks.request.mockClear()
    mocks.runtimeStatus = { state: 'connected' }
    view.rerender(<McpSettings />)
    const listener = mocks.on.mock.calls.find(([event]) => event === 'mcp.catalog.changed')?.[1]
    await act(async () => listener?.({ serverId: currentServer.id, kind: 'prompts' }))
    expect(mocks.request.mock.calls.filter(([route]) => route === 'mcp.server.list_prompts')).toHaveLength(0)
    mocks.runtimeStatus = { state: 'error', lastError: 'tools/list failed' }
    await act(async () => restart.reject(new Error('tools/list failed')))
    view.rerender(<McpSettings />)
    expect(screen.getByRole('button', { name: 'common.retry' })).toBeInTheDocument()
    expect(screen.queryByText(entry.name)).not.toBeInTheDocument()
  })

  it('refreshes open prompts tab and header version when a running plugin server restarts after upgrade', async () => {
    currentSearch = {}
    currentServer = {
      id: 'plugin-mcp-1',
      name: 'Plugin MCP',
      type: 'stdio',
      command: 'node',
      args: ['server.js'],
      installSource: 'plugin',
      sourcePluginId: 'acme-plugin',
      isActive: true
    }
    mocks.runtimeStatus = { state: 'connected', lastCheckedAt: 100 }

    let version = '1.0.0'
    let promptList = [{ id: 'p-1', name: 'fixture_prompt_1_0_0', serverId: currentServer.id, serverName: 'Plugin MCP' }]
    let resourceList = [
      { uri: 'res://1', name: 'resource_1_0_0', serverId: currentServer.id, serverName: 'Plugin MCP' }
    ]

    mocks.request.mockImplementation((channel: string) => {
      if (channel === 'mcp.server.get_version') return Promise.resolve(version)
      if (channel === 'mcp.server.list_prompts') return Promise.resolve(promptList)
      if (channel === 'mcp.server.list_resources') return Promise.resolve(resourceList)
      if (channel === 'mcp.server.list_resource_templates') return Promise.resolve([])
      return Promise.resolve(undefined)
    })

    const user = userEvent.setup()
    const { rerender } = render(<McpSettings />)

    expect(await screen.findByText('1.0.0')).toBeInTheDocument()

    await user.click(screen.getByRole('radio', { name: 'settings.mcp.tabs.prompts' }))
    expect(await screen.findByText('fixture_prompt_1_0_0')).toBeInTheDocument()
    expect(mocks.request).not.toHaveBeenCalledWith('mcp.server.list_resources', expect.anything())

    version = '1.1.0'
    promptList = [{ id: 'p-2', name: 'fixture_prompt_1_1_0', serverId: currentServer.id, serverName: 'Plugin MCP' }]
    resourceList = [{ uri: 'res://2', name: 'resource_1_1_0', serverId: currentServer.id, serverName: 'Plugin MCP' }]

    mocks.runtimeStatus = { state: 'connected', lastCheckedAt: 200 }
    rerender(<McpSettings />)

    const catalogListener = mocks.on.mock.calls.find(([event]) => event === 'mcp.catalog.changed')?.[1]
    expect(catalogListener).toBeDefined()
    act(() => {
      catalogListener?.({ serverId: currentServer.id, kind: 'prompts' })
      catalogListener?.({ serverId: currentServer.id, kind: 'resources' })
    })

    expect(await screen.findByText('1.1.0')).toBeInTheDocument()
    expect(screen.queryByText('1.0.0')).not.toBeInTheDocument()
    expect(await screen.findByText('fixture_prompt_1_1_0')).toBeInTheDocument()
    expect(screen.queryByText('fixture_prompt_1_0_0')).not.toBeInTheDocument()
    // Resources tab was never opened, so catalog invalidation should not eagerly fetch it.
    expect(mocks.request).not.toHaveBeenCalledWith('mcp.server.list_resources', expect.anything())

    await user.click(screen.getByRole('radio', { name: 'settings.mcp.tabs.resources' }))
    expect(await screen.findByText('resource_1_1_0')).toBeInTheDocument()
  })

  it('refreshes previously loaded tabs on catalog change and ignores stale out-of-order prompt responses', async () => {
    currentSearch = {}
    currentServer = {
      id: 'plugin-mcp-2',
      name: 'Plugin MCP 2',
      type: 'stdio',
      command: 'node',
      args: ['server.js'],
      isActive: true
    }
    mocks.runtimeStatus = { state: 'connected', lastCheckedAt: 100 }

    const firstPrompts =
      Promise.withResolvers<Array<{ id: string; name: string; serverId: string; serverName: string }>>()
    const secondPrompts =
      Promise.withResolvers<Array<{ id: string; name: string; serverId: string; serverName: string }>>()
    let promptCalls = 0
    let resourceList = [{ uri: 'res://1', name: 'resource_v1', serverId: currentServer.id, serverName: 'Plugin MCP 2' }]

    mocks.request.mockImplementation((channel: string) => {
      if (channel === 'mcp.server.get_version') return Promise.resolve('1.0.0')
      if (channel === 'mcp.server.list_prompts') {
        promptCalls += 1
        return promptCalls === 1 ? firstPrompts.promise : secondPrompts.promise
      }
      if (channel === 'mcp.server.list_resources') return Promise.resolve(resourceList)
      if (channel === 'mcp.server.list_resource_templates') return Promise.resolve([])
      return Promise.resolve(undefined)
    })

    const user = userEvent.setup()
    render(<McpSettings />)

    await user.click(screen.getByRole('radio', { name: 'settings.mcp.tabs.resources' }))
    expect(await screen.findByText('resource_v1')).toBeInTheDocument()

    await user.click(screen.getByRole('radio', { name: 'settings.mcp.tabs.prompts' }))
    await waitFor(() => expect(promptCalls).toBe(1))

    resourceList = [{ uri: 'res://2', name: 'resource_v2', serverId: currentServer.id, serverName: 'Plugin MCP 2' }]
    const catalogListener = mocks.on.mock.calls.find(([event]) => event === 'mcp.catalog.changed')?.[1]
    act(() => {
      catalogListener?.({ serverId: currentServer.id, kind: 'prompts' })
      catalogListener?.({ serverId: currentServer.id, kind: 'resources' })
    })
    await waitFor(() => expect(promptCalls).toBe(2))

    await act(async () => {
      secondPrompts.resolve([{ id: 'p-2', name: 'prompt_v2', serverId: currentServer.id, serverName: 'Plugin MCP 2' }])
    })
    expect(await screen.findByText('prompt_v2')).toBeInTheDocument()

    await act(async () => {
      firstPrompts.resolve([{ id: 'p-1', name: 'prompt_v1', serverId: currentServer.id, serverName: 'Plugin MCP 2' }])
    })
    expect(screen.getByText('prompt_v2')).toBeInTheDocument()
    expect(screen.queryByText('prompt_v1')).not.toBeInTheDocument()

    await user.click(screen.getByRole('radio', { name: /settings\.mcp\.tabs\.resources/ }))
    expect(await screen.findByText('resource_v2')).toBeInTheDocument()
    expect(screen.queryByText('resource_v1')).not.toBeInTheDocument()
  })

  it('shows compact manual OAuth fallback by default when browser open succeeds and expands on click', async () => {
    currentSearch = {}
    currentServer = {
      id: 'oauth-server',
      name: 'OAuth MCP',
      type: 'streamableHttp',
      baseUrl: 'https://mcp.example.com',
      isActive: true
    }
    mocks.runtimeStatus = {
      state: 'connecting',
      authorizing: true,
      authorizationUrl: 'https://auth.example.com/authorize?state=abc',
      browserOpenFailed: false
    }
    mocks.request.mockResolvedValue(undefined)
    const clipboardWriteText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)

    const user = userEvent.setup()
    render(<McpSettings />)

    expect(await screen.findByText('settings.mcp.oauth.manualFallback.title')).toBeInTheDocument()
    expect(screen.queryByText('https://auth.example.com/authorize?state=abc')).not.toBeInTheDocument()
    expect(
      screen.queryByPlaceholderText('settings.mcp.oauth.manualFallback.callbackUrlPlaceholder')
    ).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'settings.mcp.oauth.manualFallback.copyAuthUrl' }))
    expect(clipboardWriteText).toHaveBeenCalledWith('https://auth.example.com/authorize?state=abc')

    const pasteToggle = screen.getByRole('button', { name: 'settings.mcp.oauth.manualFallback.pasteCallback' })
    expect(pasteToggle).toHaveAttribute('aria-expanded', 'false')
    await user.click(pasteToggle)
    expect(pasteToggle).toHaveAttribute('aria-expanded', 'true')

    const callbackInput = screen.getByPlaceholderText('settings.mcp.oauth.manualFallback.callbackUrlPlaceholder')
    await user.type(callbackInput, 'http://127.0.0.1:12346/oauth/callback?code=pasted-1&state=abc')
    await user.click(screen.getByRole('button', { name: 'settings.mcp.oauth.manualFallback.submitCallback' }))

    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith('mcp.server.submit_oauth_callback', {
        serverId: 'oauth-server',
        callbackUrl: 'http://127.0.0.1:12346/oauth/callback?code=pasted-1&state=abc'
      })
    )
  })

  it('auto-expands manual OAuth fallback warning when browser launch fails', async () => {
    currentSearch = {}
    currentServer = {
      id: 'oauth-server',
      name: 'OAuth MCP',
      type: 'streamableHttp',
      baseUrl: 'https://mcp.example.com',
      isActive: true
    }
    mocks.runtimeStatus = {
      state: 'connecting',
      authorizing: true,
      authorizationUrl: 'https://auth.example.com/authorize?state=abc',
      browserOpenFailed: true
    }
    mocks.request.mockResolvedValue(undefined)

    const user = userEvent.setup()
    render(<McpSettings />)

    expect(await screen.findByText('settings.mcp.oauth.manualFallback.browserOpenFailedTitle')).toBeInTheDocument()
    expect(screen.queryByText('https://auth.example.com/authorize?state=abc')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'settings.mcp.oauth.manualFallback.copyAuthUrl' })).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'settings.mcp.oauth.manualFallback.pasteCallback' })
    ).not.toBeInTheDocument()

    const callbackInput = screen.getByPlaceholderText('settings.mcp.oauth.manualFallback.callbackUrlPlaceholder')
    await user.type(callbackInput, 'http://127.0.0.1:12346/oauth/callback?code=pasted-2&state=abc')
    await user.click(screen.getByRole('button', { name: 'settings.mcp.oauth.manualFallback.submitCallback' }))

    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith('mcp.server.submit_oauth_callback', {
        serverId: 'oauth-server',
        callbackUrl: 'http://127.0.0.1:12346/oauth/callback?code=pasted-2&state=abc'
      })
    )
  })

  it('enables Save when Callback Port is adjusted via ArrowUp/ArrowDown in InputNumber', async () => {
    currentSearch = {}
    currentServer = {
      id: 'oauth-port-server',
      name: 'OAuth Port MCP',
      type: 'streamableHttp',
      baseUrl: 'https://mcp.example.com',
      oauth: { callbackPort: 12346 },
      isActive: false
    }
    mocks.runtimeStatus = { state: 'connected' }

    const user = userEvent.setup()
    render(<McpSettings />)

    const saveButton = screen.getByRole('button', { name: 'common.save' })
    expect(saveButton).toBeDisabled()

    await user.click(screen.getByRole('button', { name: /settings\.mcp\.oauth\.sectionTitle/ }))
    const portInput = screen.getByDisplayValue('12346')
    await user.click(portInput)
    await user.keyboard('{ArrowUp}')

    expect(portInput).toHaveValue('12347')
    await waitFor(() => expect(saveButton).toBeEnabled())

    await user.click(saveButton)
    await waitFor(() =>
      expect(mocks.updateMcpServer).toHaveBeenCalledWith({
        body: expect.objectContaining({
          oauth: expect.objectContaining({ callbackPort: 12347 })
        })
      })
    )
    await waitFor(() => expect(saveButton).toBeDisabled())
  })

  it.each(['tab', 'activation'])('keeps resources when templates fail during %s loading', async (entry) => {
    currentSearch = {}
    currentServer = { ...currentServer, isActive: entry === 'tab', isTrusted: true }
    mocks.runtimeStatus = { state: entry === 'tab' ? 'connected' : 'disabled' }
    mocks.request.mockImplementation((channel: string) => {
      if (channel === 'mcp.server.get_version') return Promise.resolve('11.0.0')
      if (channel === 'mcp.server.list_resources') {
        return Promise.resolve([
          { uri: 'docs://guide', name: 'Available guide', serverId: currentServer.id, serverName: currentServer.name }
        ])
      }
      if (channel === 'mcp.server.list_resource_templates') return Promise.reject(new Error('Template query failed'))
      return Promise.resolve([])
    })
    const user = userEvent.setup()
    const { rerender } = render(<McpSettings />)
    if (entry === 'activation') {
      await user.click(screen.getByRole('switch'))
      await waitFor(() => expect(mocks.updateMcpServer).toHaveBeenCalledWith({ body: { isActive: true } }))
      await waitFor(() => expect(screen.getByRole('switch')).toBeEnabled())
      currentServer = { ...currentServer, isActive: true }
      mocks.runtimeStatus = { state: 'connected' }
      rerender(<McpSettings />)
    }
    await user.click(screen.getByRole('radio', { name: /settings\.mcp\.tabs\.resources/ }))
    expect(await screen.findByText('Available guide')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'settings.mcp.templates.title' })).not.toBeInTheDocument()
    expect(mocks.popupError).not.toHaveBeenCalled()
  })

  it.each(['tab', 'activation'])(
    'retries templates after a transient %s failure when returning to Resources',
    async (entry) => {
      currentSearch = {}
      currentServer = { ...currentServer, isActive: entry === 'tab', isTrusted: true }
      mocks.runtimeStatus = { state: entry === 'tab' ? 'connected' : 'disabled' }
      let failing = true
      mocks.request.mockImplementation((channel: string) => {
        if (channel === 'mcp.server.get_version') return Promise.resolve('11.0.0')
        if (channel === 'mcp.server.list_resources')
          return Promise.resolve([
            { uri: 'docs://guide', name: 'Guide', serverId: currentServer.id, serverName: currentServer.name }
          ])
        if (channel === 'mcp.server.list_resource_templates')
          return failing
            ? Promise.reject(new Error('Temporary template failure'))
            : Promise.resolve([
                {
                  name: 'Recovered template',
                  uriTemplate: 'docs://{id}',
                  serverId: currentServer.id,
                  serverName: currentServer.name
                }
              ])
        return Promise.resolve([])
      })
      const user = userEvent.setup()
      const { rerender } = render(<McpSettings />)
      if (entry === 'activation') {
        await user.click(screen.getByRole('switch'))
        await waitFor(() => expect(screen.getByRole('switch')).toBeEnabled())
        currentServer = { ...currentServer, isActive: true }
        mocks.runtimeStatus = { state: 'connected' }
        rerender(<McpSettings />)
      }
      await user.click(screen.getByRole('radio', { name: /settings\.mcp\.tabs\.resources/ }))
      expect(await screen.findByText('Guide')).toBeInTheDocument()
      await user.click(screen.getByRole('radio', { name: 'Logs' }))
      failing = false
      await user.click(screen.getByRole('radio', { name: /settings\.mcp\.tabs\.resources/ }))
      expect(await screen.findByRole('heading', { name: 'Recovered template' })).toBeInTheDocument()
      expect(screen.getByText('Guide')).toBeInTheDocument()
    }
  )

  it('replaces resources after restart despite template failure and still clears a failed resource catalog', async () => {
    currentSearch = {}
    currentServer = { ...currentServer, isActive: true }
    mocks.runtimeStatus = { state: 'connected' }
    let revision = 1
    let templateFailure = false
    let resourceFailure = false
    mocks.request.mockImplementation((channel: string) => {
      if (channel === 'mcp.server.get_version') return Promise.resolve('11.0.0')
      if (channel === 'mcp.server.list_resources') {
        return resourceFailure
          ? Promise.reject(new Error('Resource query failed'))
          : Promise.resolve([
              {
                uri: `docs://guide/${revision}`,
                name: `Guide revision ${revision}`,
                serverId: currentServer.id,
                serverName: currentServer.name
              }
            ])
      }
      if (channel === 'mcp.server.list_resource_templates') {
        return templateFailure
          ? Promise.reject(new Error('Template query failed'))
          : Promise.resolve([
              {
                uriTemplate: 'docs://{id}',
                name: 'Document template',
                serverId: currentServer.id,
                serverName: currentServer.name
              }
            ])
      }
      return Promise.resolve([])
    })
    const user = userEvent.setup()
    render(<McpSettings />)
    await user.click(screen.getByRole('radio', { name: 'settings.mcp.tabs.resources' }))
    expect(await screen.findByText('Guide revision 1')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Document template' })).toBeInTheDocument()

    const catalogListener = mocks.on.mock.calls.find(([event]) => event === 'mcp.catalog.changed')?.[1]
    revision = 2
    templateFailure = true
    act(() => catalogListener?.({ serverId: currentServer.id, kind: 'resources' }))
    expect(await screen.findByText('Guide revision 2')).toBeInTheDocument()
    expect(screen.queryByText('Guide revision 1')).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Document template' })).not.toBeInTheDocument()

    resourceFailure = true
    templateFailure = false
    act(() => catalogListener?.({ serverId: currentServer.id, kind: 'resources' }))
    await waitFor(() => expect(screen.queryByText('Guide revision 2')).not.toBeInTheDocument())
    expect(screen.queryByRole('heading', { name: 'Document template' })).not.toBeInTheDocument()
  })

  it.each(['success', 'failure'])(
    'ignores a stale resource/template %s after a newer catalog arrives',
    async (outcome) => {
      currentSearch = {}
      currentServer = { ...currentServer, isActive: true }
      mocks.runtimeStatus = { state: 'connected' }
      const resources = Promise.withResolvers<unknown[]>()
      const templates = Promise.withResolvers<unknown[]>()
      let latest = false
      mocks.request.mockImplementation((channel: string) => {
        if (channel === 'mcp.server.get_version') return Promise.resolve('11.0.0')
        if (channel === 'mcp.server.list_resources')
          return latest
            ? Promise.resolve([
                { uri: 'docs://new', name: 'Newest guide', serverId: currentServer.id, serverName: currentServer.name }
              ])
            : resources.promise
        if (channel === 'mcp.server.list_resource_templates')
          return latest
            ? Promise.resolve([
                {
                  uriTemplate: 'docs://new/{id}',
                  name: 'Newest template',
                  serverId: currentServer.id,
                  serverName: currentServer.name
                }
              ])
            : templates.promise
        return Promise.resolve([])
      })
      const user = userEvent.setup()
      render(<McpSettings />)
      await user.click(screen.getByRole('radio', { name: 'settings.mcp.tabs.resources' }))
      latest = true
      const catalogListener = mocks.on.mock.calls.find(([event]) => event === 'mcp.catalog.changed')?.[1]
      act(() => catalogListener?.({ serverId: currentServer.id, kind: 'resources' }))
      expect(await screen.findByText('Newest guide')).toBeInTheDocument()
      await act(async () => {
        resources.resolve([
          { uri: 'docs://old', name: 'Stale guide', serverId: currentServer.id, serverName: currentServer.name }
        ])
        if (outcome === 'failure') templates.reject(new Error('Stale template failure'))
        else
          templates.resolve([
            {
              uriTemplate: 'docs://old/{id}',
              name: 'Stale template',
              serverId: currentServer.id,
              serverName: currentServer.name
            }
          ])
      })
      expect(screen.getByText('Newest guide')).toBeInTheDocument()
      expect(screen.getByRole('heading', { name: 'Newest template' })).toBeInTheDocument()
      expect(screen.queryByText('Stale guide')).not.toBeInTheDocument()
      expect(screen.queryByRole('heading', { name: 'Stale template' })).not.toBeInTheDocument()
    }
  )
})
