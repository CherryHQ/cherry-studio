import { EventEmitter } from 'events'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const { windowManagerMock, mainWindowServiceMock, createFakeWindow } = vi.hoisted(() => {
  const createFakeWindow = () => {
    let destroyed = false
    const window = Object.assign(new EventEmitter(), {
      webContents: { on: vi.fn(), setWindowOpenHandler: vi.fn() },
      isDestroyed: () => destroyed,
      destroy: () => {
        destroyed = true
        window.emit('closed')
        window.removeAllListeners()
      }
    })
    return window
  }

  const windows = new Map<string, ReturnType<typeof createFakeWindow>>()
  let createdListener: ((managed: { id: string; window: unknown }) => void) | undefined
  let nextId = 1
  const windowManagerMock = {
    onWindowCreatedByType: vi.fn((_type: string, listener: (managed: { id: string; window: unknown }) => void) => {
      createdListener = listener
      return { dispose: () => (createdListener = undefined) }
    }),
    open: vi.fn(() => {
      const id = `quick-${nextId++}`
      const window = createFakeWindow()
      windows.set(id, window)
      createdListener?.({ id, window })
      return id
    }),
    close: vi.fn((id: string) => {
      windows.get(id)?.destroy()
      windows.delete(id)
    }),
    getWindow: vi.fn((id: string) => windows.get(id))
  }

  let mainCreatedListener: ((window: unknown) => void) | undefined
  const mainWindowServiceMock = {
    onMainWindowCreated: vi.fn((listener: (window: unknown) => void) => {
      mainCreatedListener = listener
      return { dispose: () => (mainCreatedListener = undefined) }
    }),
    fireMainWindowCreated: (window: unknown) => mainCreatedListener?.(window)
  }

  return { windowManagerMock, mainWindowServiceMock, createFakeWindow }
})

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({ WindowManager: windowManagerMock, MainWindowService: mainWindowServiceMock })
})

vi.mock('@main/core/platform', () => ({ isMac: false, isWin: false, isLinux: true }))

vi.mock('electron', () => ({
  app: { hide: vi.fn() },
  BrowserWindow: { getFocusedWindow: vi.fn(() => null) },
  screen: {}
}))

import { BaseService } from '@main/core/lifecycle'

import { QuickAssistantService } from '../QuickAssistantService'

const trackedDisposableCount = (service: QuickAssistantService) =>
  (service as unknown as { _disposables: unknown[] })._disposables.length

describe('QuickAssistantService disposable tracking', () => {
  beforeEach(() => {
    BaseService.resetInstances()
  })

  it('does not accumulate disposables across quick window recreation', async () => {
    const service = new QuickAssistantService()
    await service._doInit()
    const baseline = trackedDisposableCount(service)

    for (let i = 0; i < 5; i++) {
      await service._doActivate()
      await service._doDeactivate()
    }

    expect(trackedDisposableCount(service)).toBe(baseline)
  })

  it('does not accumulate disposables across main window recreation', async () => {
    const service = new QuickAssistantService()
    await service._doInit()
    const baseline = trackedDisposableCount(service)

    for (let i = 0; i < 5; i++) {
      const mainWindow = createFakeWindow()
      mainWindowServiceMock.fireMainWindowCreated(mainWindow)
      mainWindow.destroy()
    }

    expect(trackedDisposableCount(service)).toBe(baseline)
  })
})
