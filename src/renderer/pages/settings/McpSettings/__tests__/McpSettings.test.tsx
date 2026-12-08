import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { loggerService } from '@logger'
import type { UpdateMcpServerDto } from '@shared/data/api/schemas/mcpServers'
import type { McpServer } from '@shared/data/types/mcpServer'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { mcpErrorCodes } from '@shared/ipc/errors/mcp'
import type { McpServerLogEntry } from '@shared/types/mcp'

import McpSettings from '../McpSettings'
import { formatMcpLogs } from '../utils'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  invalidate: vi.fn(),
  navigate: vi.fn(),
  on: vi.fn<(event: string, callback: (log: McpServerLogEntry & { serverId: string }) => void) => () => void>(() =>
    vi.fn()
  ),
  request: vi.fn(),
  popupError: vi.fn(),
  readServer: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  updateMcpServer: vi.fn()
}))

let currentServer: McpServer
let currentSearch: { autoEnable?: 'true' }

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate,
  useParams: () => ({ serverId: currentServer.id }),
  getRouteApi: () => ({ useSearch: () => currentSearch })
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
  return {
    ...actual,
    useQuery: (_path: string, { query }: { query: { id: string } }) => ({
      data: { items: [mocks.readServer(query.id)] },
      isLoading: false
    }),
    useMutation: (_method: string, path: string) => ({
      trigger: ({ body }: { body: UpdateMcpServerDto }) => mocks.updateMcpServer(path, body)
    }),
    useInvalidateCache: () => mocks.invalidate
  }
})
vi.mock('@renderer/services/toast', () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError
  }
}))
vi.mock('@renderer/hooks/useMcpRuntimeStatus', () => ({
  useMcpRuntimeStatus: () => ({ state: 'disabled', lastError: undefined })
}))
vi.mock('@renderer/hooks/useTheme', () => ({ useTheme: () => ({ theme: 'light' }) }))

vi.mock('@renderer/components/CollapsibleSearchBar', () => ({ default: () => null }))

vi.mock('@renderer/components/SettingsPrimitives', () => ({
  SettingContainer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SettingDivider: () => <hr />,
  SettingTitle: ({ children }: { children: ReactNode }) => <div>{children}</div>
}))
vi.mock('@renderer/pages/settings/McpSettings/McpDescription', () => ({ default: () => null }))
vi.mock('../McpPrompt', () => ({ default: () => null }))
vi.mock('../McpResource', () => ({ default: () => null }))
vi.mock('../McpTool', () => ({ default: () => null }))

vi.mock('@renderer/components/mcp/McpServerFields', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    McpEndpointField: () => null,
    McpIdentityFields: ({
      form
    }: {
      form: {
        register: (name: 'name') => Record<string, unknown>
        watch: (name: 'isActive') => boolean
      }
    }) => (
      <>
        <label>
          Server name
          <input {...form.register('name')} />
        </label>
        <output aria-label="Form active value">{String(form.watch('isActive'))}</output>
      </>
    ),
    McpRuntimeFields: () => null,
    McpTransportFields: () => null
  }
})

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<object>()
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key })
  }
})

const spawnMessage = 'spawn /nonexistent/cherry-bogus-bin ENOENT'

function renderWithPersistedActivation({
  failWrite,
  revalidatedActive,
  failRequest = 'mcp.server.refresh_tools',
  error = new IpcError(mcpErrorCodes.STDIO_SPAWN_ENOENT, spawnMessage),
  stopError
}: {
  failWrite?: { active: boolean; error: Error }
  revalidatedActive?: boolean
  failRequest?: 'mcp.server.refresh_tools' | 'mcp.server.list_resources'
  error?: Error
  stopError?: Error
} = {}) {
  const serverId = currentServer.id
  const snapshots = [currentServer.isActive]
  const revalidate = () => {
    rerender(<McpSettings />)
  }
  mocks.invalidate.mockImplementation(async () => {
    if (revalidatedActive !== undefined) currentServer = { ...currentServer, isActive: revalidatedActive }
    revalidate()
  })
  mocks.updateMcpServer.mockImplementation(async (path: string, body: UpdateMcpServerDto) => {
    expect(path).toBe(`/mcp-servers/${serverId}`)
    if (failWrite && failWrite.active === body.isActive) throw failWrite.error
    currentServer = { ...currentServer, ...body }
    if (body.isActive !== undefined) snapshots.push(body.isActive)
    revalidate()
  })
  mocks.request.mockImplementation(async (route: string) => {
    if (route === failRequest) throw error
    if (route === 'mcp.server.stop' && stopError) throw stopError
    return []
  })
  const { rerender } = render(<McpSettings />)
  return { snapshots, serverId }
}

describe('McpSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.request.mockReset().mockResolvedValue([])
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
    mocks.updateMcpServer.mockResolvedValue(undefined)
    mocks.readServer.mockImplementation((id: string) => (currentServer.id === id ? currentServer : undefined))
  })

  it('consumes protocol auto-enable and shows the run confirmation once without enabling when canceled', async () => {
    render(<McpSettings />)

    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1))

    expect(mocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'settings.mcp.protocolInstallWarning.title' })
    )
    expect(mocks.confirm.mock.calls[0][0].content).toMatchObject({ props: { server: currentServer } })
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/settings/mcp/settings/$serverId',
      params: { serverId: currentServer.id },
      search: {},
      replace: true
    })
    expect(mocks.updateMcpServer).not.toHaveBeenCalled()
  })

  it('rolls back a manual spawn failure for a protocol-installed server', async () => {
    currentSearch = {}
    mocks.confirm.mockResolvedValue(true)
    const { snapshots, serverId } = renderWithPersistedActivation()

    await userEvent.setup().click(screen.getByRole('switch'))

    await waitFor(() =>
      expect(mocks.popupError).toHaveBeenCalledWith(expect.objectContaining({ content: spawnMessage }))
    )
    expect(snapshots).toEqual([false, true, false])
    expect(mocks.readServer).toHaveBeenLastCalledWith(serverId)
    expect(screen.getByRole('switch')).not.toBeChecked()
    expect(mocks.popupError).toHaveBeenCalledTimes(1)
    expect(mocks.request).toHaveBeenCalledWith('mcp.server.refresh_tools', { serverId })
    expect(mocks.request.mock.calls.filter(([route]) => route === 'mcp.server.stop')).toEqual([
      ['mcp.server.stop', { serverId }]
    ])
    for (const route of ['list_prompts', 'list_resources', 'list_resource_templates']) {
      expect(mocks.request).not.toHaveBeenCalledWith(`mcp.server.${route}`, expect.anything())
    }
    expect(screen.getByLabelText('Form active value')).toHaveTextContent(/^false$/)
  })

  it('keeps protocol auto-enable active after the same spawn failure', async () => {
    mocks.confirm.mockResolvedValue(true)
    const { snapshots, serverId } = renderWithPersistedActivation()

    await waitFor(() =>
      expect(mocks.popupError).toHaveBeenCalledWith(expect.objectContaining({ content: spawnMessage }))
    )
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    expect(snapshots).toEqual([false, true])
    expect(screen.getByRole('switch')).toBeChecked()
    expect(mocks.updateMcpServer).not.toHaveBeenCalledWith(`/mcp-servers/${serverId}`, { isActive: false })
    expect(mocks.request).not.toHaveBeenCalledWith('mcp.server.stop', expect.anything())
  })

  it.each([
    { failRequest: 'mcp.server.refresh_tools', message: 'tools/list rejected' },
    { failRequest: 'mcp.server.list_resources', message: 'list_resources rejected' }
  ] as const)('keeps the row active when $failRequest rejects after connecting', async ({ failRequest, message }) => {
    currentSearch = {}
    currentServer = { ...currentServer, isTrusted: true }
    const { snapshots, serverId } = renderWithPersistedActivation({ failRequest, error: new Error(message) })

    await userEvent.setup().click(screen.getByRole('switch'))

    await waitFor(() => expect(mocks.popupError).toHaveBeenCalledWith(expect.objectContaining({ content: message })))
    expect(snapshots).toEqual([false, true])
    expect(screen.getByRole('switch')).toBeChecked()
    expect(screen.getByLabelText('Form active value')).toHaveTextContent(/^true$/)
    expect(mocks.updateMcpServer).not.toHaveBeenCalledWith(`/mcp-servers/${serverId}`, { isActive: false })
    expect(mocks.request).not.toHaveBeenCalledWith('mcp.server.stop', expect.anything())
  })

  it('does not start or compensate if the enabling write fails', async () => {
    currentSearch = {}
    currentServer = { ...currentServer, isTrusted: true }
    const error = new Error('enable failed')
    const { snapshots, serverId } = renderWithPersistedActivation({ failWrite: { active: true, error } })

    await userEvent.setup().click(screen.getByRole('switch'))

    await waitFor(() =>
      expect(mocks.popupError).toHaveBeenCalledWith(expect.objectContaining({ content: error.message }))
    )
    expect(snapshots).toEqual([false])
    expect(screen.getByRole('switch')).not.toBeChecked()
    expect(mocks.updateMcpServer.mock.calls).toEqual([[`/mcp-servers/${serverId}`, { isActive: true }]])
    expect(mocks.request).not.toHaveBeenCalled()
  })

  it('uses the closed row read after the rollback write rejects', async () => {
    currentSearch = {}
    currentServer = { ...currentServer, isTrusted: true }
    const error = new Error('rollback write failed')
    const warn = vi.spyOn(loggerService, 'warn').mockImplementation(() => {})
    const { snapshots, serverId } = renderWithPersistedActivation({
      failWrite: { active: false, error },
      revalidatedActive: false
    })

    await userEvent.setup().click(screen.getByRole('switch'))

    await waitFor(() =>
      expect(mocks.popupError).toHaveBeenCalledWith(expect.objectContaining({ content: spawnMessage }))
    )
    expect(snapshots).toEqual([false, true])
    expect(mocks.updateMcpServer.mock.calls).toEqual([
      [`/mcp-servers/${serverId}`, { isActive: true }],
      [`/mcp-servers/${serverId}`, { isActive: false }]
    ])
    expect(mocks.invalidate).toHaveBeenCalledWith('/mcp-servers')
    expect(mocks.invalidate.mock.invocationCallOrder[0]).toBeGreaterThan(
      mocks.updateMcpServer.mock.invocationCallOrder[1]
    )
    expect(mocks.readServer).toHaveBeenLastCalledWith(serverId)
    expect(mocks.readServer.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      mocks.invalidate.mock.invocationCallOrder[0]
    )
    expect(screen.getByRole('switch')).not.toBeChecked()
    expect(screen.getByLabelText('Form active value')).toHaveTextContent(/^false$/)
    expect(warn).toHaveBeenCalledWith(expect.any(String), { serverId, error })
    expect(mocks.request).not.toHaveBeenCalledWith('mcp.server.stop', expect.anything())
    expect(mocks.popupError).toHaveBeenCalledTimes(1)
  })

  it.each(['write', 'stop'] as const)('preserves the original spawn error when rollback %s fails', async (step) => {
    currentSearch = {}
    currentServer = { ...currentServer, isTrusted: true }
    const error = new Error(`rollback ${step} failed`)
    const warn = vi.spyOn(loggerService, 'warn').mockImplementation(() => {})
    const writeFails = step === 'write'
    const { snapshots, serverId } = renderWithPersistedActivation(
      writeFails ? { failWrite: { active: false, error } } : { stopError: error }
    )

    await userEvent.setup().click(screen.getByRole('switch'))

    await waitFor(() =>
      expect(mocks.popupError).toHaveBeenCalledWith(expect.objectContaining({ content: spawnMessage }))
    )
    expect(mocks.popupError).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.any(String), { serverId, error })
    expect(mocks.updateMcpServer).toHaveBeenLastCalledWith(`/mcp-servers/${serverId}`, { isActive: false })
    if (writeFails) {
      expect(snapshots).toEqual([false, true])
      expect(mocks.invalidate).toHaveBeenCalledWith('/mcp-servers')
      expect(mocks.readServer.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
        mocks.invalidate.mock.invocationCallOrder[0]
      )
      expect(screen.getByRole('switch')).toBeChecked()
      expect(screen.getByLabelText('Form active value')).toHaveTextContent(/^true$/)
      expect(mocks.request).not.toHaveBeenCalledWith('mcp.server.stop', expect.anything())
    } else {
      expect(snapshots).toEqual([false, true, false])
      expect(mocks.readServer).toHaveBeenLastCalledWith(serverId)
      expect(screen.getByRole('switch')).not.toBeChecked()
      expect(screen.getByLabelText('Form active value')).toHaveTextContent(/^false$/)
      expect(mocks.request).toHaveBeenCalledWith('mcp.server.stop', { serverId })
    }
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
      expect(mocks.request).toHaveBeenCalledWith('mcp.server.get_version', { serverId: currentServer.id })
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

  it('deletes via the mcp.server.remove IPC channel, refreshes the cache, and navigates back', async () => {
    currentSearch = {}
    currentServer = { id: 'server-a', name: 'Server A', type: 'stdio', command: 'server-a', isActive: false }
    mocks.confirm.mockResolvedValue(true)
    mocks.request.mockResolvedValue(undefined)

    const user = userEvent.setup()
    render(<McpSettings />)
    await user.click(screen.getByRole('button', { name: /common\.delete/ }))

    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith({ to: '/settings/mcp' }))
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

    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith({ to: '/settings/mcp' }))
    expect(mocks.toastSuccess).toHaveBeenCalled()
    expect(mocks.toastError).not.toHaveBeenCalled()
  })
})
