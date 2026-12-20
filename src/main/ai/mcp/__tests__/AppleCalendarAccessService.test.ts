import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type ServerRow = { id: string; name: string; installSource: string; isActive: boolean }

const mocks = vi.hoisted(() => ({
  supported: true,
  helperStatus: 'not-determined',
  helperFails: false,
  helperGate: undefined as Promise<void> | undefined,
  runHelper: vi.fn(),
  helperOptions: vi.fn(),
  servers: [] as ServerRow[],
  restartServer: vi.fn(async () => {}),
  listeners: new Map<string, () => void>(),
  connectionOpening: undefined as ((server: ServerRow) => void) | undefined
}))

vi.mock('node:child_process', async () => {
  const { promisify } = await import('node:util')
  const execFile = Object.assign(vi.fn(), {
    [promisify.custom]: async (_file: string, args: string[], options: { timeout?: number; signal?: AbortSignal }) => {
      mocks.runHelper(args)
      mocks.helperOptions(args[0], options)
      await mocks.helperGate
      if (mocks.helperFails) throw new Error('Command timed out')
      return { stdout: `${JSON.stringify({ status: mocks.helperStatus })}\n`, stderr: '' }
    }
  })
  return { execFile, default: { execFile } }
})
vi.mock('electron', () => ({
  app: {
    on: (event: string, listener: () => void) => mocks.listeners.set(event, listener),
    removeListener: (event: string) => mocks.listeners.delete(event)
  },
  shell: { openExternal: vi.fn() }
}))
vi.mock('@application', () => ({
  application: {
    get: vi.fn(() => ({
      restartServer: mocks.restartServer,
      onConnectionOpening: (listener: (server: ServerRow) => void) => {
        mocks.connectionOpening = listener
        return { dispose: () => (mocks.connectionOpening = undefined) }
      }
    })),
    getPath: vi.fn(() => '/app/Contents/Helpers/cherry-apple-calendar')
  }
}))
vi.mock('@data/services/McpServerService', () => ({
  mcpServerService: {
    list: ({ isActive }: { isActive?: boolean }) => ({
      items: mocks.servers.filter((server) => isActive === undefined || server.isActive === isActive)
    })
  }
}))
vi.mock('@data/services/mcpServerSupport', () => ({ isMcpServerSupportedHere: () => mocks.supported }))

const { BaseService } = await import('@main/core/lifecycle')
const { AppleCalendarAccessService } = await import('../AppleCalendarAccessService')

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

/** Fires the focus listener and lets its helper read settle. */
async function focusWindow() {
  mocks.listeners.get('browser-window-focus')?.()
  await settle()
}

/** Has the runtime open a connection to the server, which starts a new helper, and lets its read settle. */
async function openConnection(server: ServerRow = enabledServer) {
  mocks.connectionOpening?.(server)
  await settle()
}

const enabledServer = { id: 'calendar-1', name: '@cherry/apple-calendar', installSource: 'builtin', isActive: true }

describe('AppleCalendarAccessService', () => {
  let service: InstanceType<typeof AppleCalendarAccessService>

  async function start() {
    BaseService.resetInstances()
    service = new AppleCalendarAccessService()
    await service._doInit()
    await settle()
  }

  beforeEach(async () => {
    mocks.supported = true
    mocks.helperStatus = 'not-determined'
    mocks.helperFails = false
    mocks.helperGate = undefined
    mocks.servers = [enabledServer]
    await start()
    // The enabled server connects as the app starts.
    await openConnection()
    mocks.runHelper.mockClear()
    mocks.helperOptions.mockClear()
    mocks.restartServer.mockClear()
  })

  afterEach(async () => {
    await service._doStop()
  })

  // A running helper never sees access change, so the server must restart for a grant to apply.
  it('restarts the enabled server when a read differs from the previous one', async () => {
    await expect(service.getStatus()).resolves.toBe('not-determined')
    await service.getStatus()
    expect(mocks.restartServer).not.toHaveBeenCalled()

    mocks.helperStatus = 'full-access'
    await expect(service.requestAccess()).resolves.toBe('full-access')

    expect(mocks.runHelper).toHaveBeenLastCalledWith(['request-access'])
    expect(mocks.restartServer).toHaveBeenCalledExactlyOnceWith('calendar-1')
  })

  it('leaves the server alone when it is disabled', async () => {
    mocks.servers = [{ ...enabledServer, isActive: false }]
    await service.getStatus()
    mocks.helperStatus = 'full-access'
    await service.getStatus()

    expect(mocks.restartServer).not.toHaveBeenCalled()
  })

  // A revoked grant keeps working in the old helper, so focus must catch changes made in System Settings.
  it('rereads on window focus while the server is enabled, restarting it after a revocation', async () => {
    mocks.helperStatus = 'denied'
    await focusWindow()
    expect(mocks.runHelper).toHaveBeenCalledExactlyOnceWith(['status'])
    expect(mocks.restartServer).toHaveBeenCalledExactlyOnceWith('calendar-1')

    mocks.runHelper.mockClear()
    mocks.servers = [{ ...enabledServer, isActive: false }]
    await focusWindow()
    expect(mocks.runHelper).not.toHaveBeenCalled()
  })

  // Auto create enables the server without any read, and the user may then change access in System Settings.
  it('reads the status a new helper starts with, so the first change after it restarts the server', async () => {
    await service._doStop()
    await start()
    expect(mocks.runHelper).not.toHaveBeenCalled()

    mocks.helperStatus = 'denied'
    await openConnection()
    expect(mocks.runHelper).toHaveBeenCalledExactlyOnceWith(['status'])

    mocks.helperStatus = 'full-access'
    await focusWindow()
    expect(mocks.restartServer).toHaveBeenCalledExactlyOnceWith('calendar-1')
  })

  // Without that read, nothing says which access the running helper has.
  it('restarts the server once on the first read after the read for its new helper failed', async () => {
    await service._doStop()
    await start()
    mocks.helperFails = true
    await openConnection()

    mocks.helperFails = false
    mocks.helperStatus = 'denied'
    await focusWindow()
    expect(mocks.restartServer).toHaveBeenCalledExactlyOnceWith('calendar-1')
    await focusWindow()
    expect(mocks.restartServer).toHaveBeenCalledOnce()
  })

  // The helper and its starting read are separate processes, so access can change between them.
  it('restarts once on the next read when a new helper starts with a status other than the last one', async () => {
    mocks.helperStatus = 'full-access'
    await focusWindow()
    mocks.restartServer.mockClear()

    mocks.helperStatus = 'denied'
    await openConnection()
    expect(mocks.restartServer).not.toHaveBeenCalled()
    await focusWindow()
    expect(mocks.restartServer).toHaveBeenCalledExactlyOnceWith('calendar-1')
    await focusWindow()
    expect(mocks.restartServer).toHaveBeenCalledOnce()
  })

  it('reads nothing when a user server sharing its name connects', async () => {
    await openConnection({ ...enabledServer, id: 'user-copy', installSource: 'manual' })
    expect(mocks.runHelper).not.toHaveBeenCalled()
  })

  it('runs one focus read at a time', async () => {
    let finish!: () => void
    mocks.helperGate = new Promise((resolve) => (finish = resolve))
    await focusWindow()
    await focusWindow()
    expect(mocks.runHelper).toHaveBeenCalledOnce()

    finish()
    await settle()
    await focusWindow()
    expect(mocks.runHelper).toHaveBeenCalledTimes(2)
  })

  it('keeps the last status when the helper fails, so the next read compares against it', async () => {
    mocks.helperFails = true
    await expect(service.getStatus()).rejects.toThrow('Command timed out')
    await focusWindow()

    mocks.helperFails = false
    mocks.helperStatus = 'full-access'
    await service.getStatus()
    expect(mocks.restartServer).toHaveBeenCalledExactlyOnceWith('calendar-1')
  })

  // Names are labels: a server the user created may share the built-in one's name.
  it('restarts the built-in server when another server shares its name', async () => {
    mocks.servers = [{ ...enabledServer, id: 'user-copy', installSource: 'manual' }, enabledServer]
    mocks.helperStatus = 'full-access'
    await service.getStatus()
    expect(mocks.restartServer).toHaveBeenCalledExactlyOnceWith('calendar-1')
  })

  // The prompt stays up until the user answers, so only the silent status read may time out.
  it('gives the status read a timeout but lets the prompt wait for the user', async () => {
    await service.getStatus()
    await service.requestAccess()

    expect(mocks.helperOptions).toHaveBeenCalledWith('status', expect.objectContaining({ timeout: 10_000 }))
    expect(mocks.helperOptions.mock.lastCall).toEqual(['request-access', expect.anything()])
    expect(mocks.helperOptions.mock.lastCall?.[1].timeout).toBeUndefined()
  })

  // The Grant button and both server switches can ask while one prompt is open.
  it('shares one prompt among requests made while it is open', async () => {
    let answer!: () => void
    mocks.helperGate = new Promise((resolve) => (answer = resolve))
    mocks.helperStatus = 'full-access'
    const requests = [service.requestAccess(), service.requestAccess()]
    answer()

    await expect(Promise.all(requests)).resolves.toEqual(['full-access', 'full-access'])
    expect(mocks.runHelper).toHaveBeenCalledExactlyOnceWith(['request-access'])
    expect(mocks.restartServer).toHaveBeenCalledOnce()

    await service.requestAccess()
    expect(mocks.runHelper).toHaveBeenCalledTimes(2)
  })

  it('ends a pending prompt when the service stops', async () => {
    mocks.helperGate = new Promise(() => {})
    void service.requestAccess().catch(() => {})
    await settle()
    const signal: AbortSignal = mocks.helperOptions.mock.lastCall?.[1].signal
    expect(signal.aborted).toBe(false)

    await service._doStop()
    expect(signal.aborted).toBe(true)
    mocks.helperGate = undefined
    await start()
  })

  it('reports a failure to open System Settings', async () => {
    const { shell } = await import('electron')
    vi.mocked(shell.openExternal).mockRejectedValueOnce(new Error('launch failed'))
    await expect(service.openSettings()).rejects.toThrow('launch failed')
  })

  it('reports restricted where the helper cannot run, without running it', async () => {
    mocks.supported = false

    await expect(service.getStatus()).resolves.toBe('restricted')
    expect(mocks.runHelper).not.toHaveBeenCalled()
  })
})
