import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  isMac: true,
  helperStatus: 'not-determined',
  runHelper: vi.fn(),
  server: undefined as { id: string; name: string; installSource: string; isActive: boolean } | undefined,
  restartServer: vi.fn(async () => {}),
  listeners: new Map<string, () => void>()
}))

vi.mock('node:child_process', async () => {
  const { promisify } = await import('node:util')
  const execFile = Object.assign(vi.fn(), {
    [promisify.custom]: async (_file: string, args: string[]) => {
      mocks.runHelper(args)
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
    get: vi.fn(() => ({ restartServer: mocks.restartServer })),
    getPath: vi.fn(() => '/app/Contents/Helpers/cherry-apple-calendar')
  }
}))
vi.mock('@data/services/McpServerService', () => ({
  mcpServerService: { findByIdOrName: vi.fn(() => mocks.server) }
}))
vi.mock('@main/core/platform', () => ({
  get isMac() {
    return mocks.isMac
  }
}))

const { BaseService } = await import('@main/core/lifecycle')
const { AppleCalendarAccessService } = await import('../AppleCalendarAccessService')

/** Fires the focus listener and lets its helper read settle. */
async function focusWindow() {
  mocks.listeners.get('browser-window-focus')?.()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

const enabledServer = { id: 'calendar-1', name: '@cherry/apple-calendar', installSource: 'builtin', isActive: true }

describe('AppleCalendarAccessService', () => {
  let service: InstanceType<typeof AppleCalendarAccessService>

  beforeEach(async () => {
    mocks.isMac = true
    mocks.helperStatus = 'not-determined'
    mocks.server = enabledServer
    mocks.runHelper.mockClear()
    mocks.restartServer.mockClear()
    BaseService.resetInstances()
    service = new AppleCalendarAccessService()
    await service._doInit()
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
    mocks.server = { ...enabledServer, isActive: false }
    await service.getStatus()
    mocks.helperStatus = 'full-access'
    await service.getStatus()

    expect(mocks.restartServer).not.toHaveBeenCalled()
  })

  // A revoked grant keeps working in the old helper, so focus must catch changes made in System Settings.
  it('rereads on window focus while the server is enabled, restarting it after a revocation', async () => {
    mocks.helperStatus = 'full-access'
    await focusWindow()
    expect(mocks.runHelper).toHaveBeenCalledExactlyOnceWith(['status'])

    mocks.helperStatus = 'denied'
    await focusWindow()
    expect(mocks.restartServer).toHaveBeenCalledExactlyOnceWith('calendar-1')

    mocks.runHelper.mockClear()
    mocks.server = { ...enabledServer, isActive: false }
    await focusWindow()
    expect(mocks.runHelper).not.toHaveBeenCalled()
  })

  it('reports a failure to open System Settings', async () => {
    const { shell } = await import('electron')
    vi.mocked(shell.openExternal).mockRejectedValueOnce(new Error('launch failed'))
    await expect(service.openSettings()).rejects.toThrow('launch failed')
  })

  it('reports restricted off macOS without running the helper', async () => {
    mocks.isMac = false

    await expect(service.getStatus()).resolves.toBe('restricted')
    expect(mocks.runHelper).not.toHaveBeenCalled()
  })
})
