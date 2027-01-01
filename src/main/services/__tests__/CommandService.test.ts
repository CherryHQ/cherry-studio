import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      error: vi.fn(),
      warn: vi.fn()
    })
  }
}))

vi.mock('@data/PreferenceService', async () => {
  const { MockMainPreferenceServiceExport } = await import('@test-mocks/main/PreferenceService')
  return MockMainPreferenceServiceExport
})

const {
  windowServiceMock,
  openSettingsInMainWindowMock,
  quickAssistantServiceMock,
  selectionServiceMock,
  windowManagerMock,
  handleZoomFactorMock,
  showNativePopupMenuMock
} = vi.hoisted(() => ({
  windowServiceMock: {
    toggleMainWindow: vi.fn()
  },
  openSettingsInMainWindowMock: vi.fn(),
  quickAssistantServiceMock: {
    toggleQuickAssistant: vi.fn()
  },
  selectionServiceMock: {
    toggleEnabled: vi.fn(),
    processSelectTextByShortcut: vi.fn()
  },
  windowManagerMock: {
    getWindowsByType: vi.fn((): any[] => []),
    getWindow: vi.fn()
  },
  handleZoomFactorMock: vi.fn(),
  showNativePopupMenuMock: vi.fn()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    MainWindowService: windowServiceMock,
    QuickAssistantService: quickAssistantServiceMock,
    SelectionService: selectionServiceMock,
    WindowManager: windowManagerMock
  } as any)
})

vi.mock('@main/core/lifecycle', () => {
  class MockBaseService {}

  return {
    BaseService: MockBaseService,
    Injectable: () => (target: unknown) => target,
    ServicePhase: () => (target: unknown) => target,
    Phase: { WhenReady: 'whenReady' },
    toDisposable: (dispose: () => void) => ({ dispose })
  }
})

vi.mock('@main/utils/zoom', () => ({
  handleZoomFactor: handleZoomFactorMock
}))

vi.mock('@main/services/nativePopupMenu', () => ({
  showNativePopupMenu: showNativePopupMenuMock
}))

vi.mock('@main/services/mainWindowNavigation', () => ({
  openSettingsInMainWindow: openSettingsInMainWindowMock
}))

import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'

import { CommandService } from '../CommandService'

describe('CommandService', () => {
  let service: CommandService

  beforeEach(async () => {
    vi.clearAllMocks()
    MockMainPreferenceServiceUtils.resetMocks()
    windowManagerMock.getWindowsByType.mockReturnValue([])
    service = new CommandService()
    await (service as any).onInit()
  })

  it('blocks commands when enablement is not satisfied', () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.enabled', false)

    expect(service.canExecute('quick_assistant.toggle')).toBe(false)
    service.execute('quick_assistant.toggle')

    expect(quickAssistantServiceMock.toggleQuickAssistant).not.toHaveBeenCalled()
  })

  it('executes enabled feature commands', () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.selection.enabled', true)

    service.execute('selection.capture_text')

    expect(selectionServiceMock.processSelectTextByShortcut).toHaveBeenCalledTimes(1)
  })

  it('preserves the efficiency-mode settings destination and opens the overview in minimal mode', () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('ui.mode', 'efficiency')
    service.execute('app.settings.open')
    expect(openSettingsInMainWindowMock).toHaveBeenLastCalledWith()

    MockMainPreferenceServiceUtils.setPreferenceValue('ui.mode', 'minimal')
    service.execute('app.settings.open')

    expect(openSettingsInMainWindowMock).toHaveBeenLastCalledWith('/settings')
  })

  it.each([
    ['screenshot.capture', 'feature.screenshot.enabled'],
    ['interpretation.toggle', 'feature.interpretation.enabled'],
    ['interpretation.pause', 'feature.interpretation.enabled'],
    ['interpretation.focus', 'feature.interpretation.enabled']
  ] as const)('gates %s on the feature preference through the command context', (command, preference) => {
    service.registerHandler(command, vi.fn())

    MockMainPreferenceServiceUtils.setPreferenceValue(preference, true)
    expect(service.canExecute(command)).toBe(true)

    MockMainPreferenceServiceUtils.setPreferenceValue(preference, false)
    expect(service.canExecute(command)).toBe(false)
  })

  it('passes the target window to zoom commands', () => {
    const window = { isDestroyed: vi.fn(() => false) } as any

    service.execute('app.zoom.in', window)

    expect(handleZoomFactorMock).toHaveBeenCalledWith([window], expect.any(Number))
  })

  it('falls back to all main windows for zoom commands without an explicit target window', () => {
    const mainWindow = { isDestroyed: vi.fn(() => false) } as any
    windowManagerMock.getWindowsByType.mockReturnValue([mainWindow])

    service.execute('app.zoom.reset')

    expect(handleZoomFactorMock).toHaveBeenCalledWith([mainWindow], 0, true)
  })

  describe('showNativePopupMenu', () => {
    it('pops the menu up on the caller window', () => {
      const window = { id: 7 }
      windowManagerMock.getWindow.mockReturnValue(window)
      const model = { location: 'topic.context', items: [] }
      const anchor = { x: 1, y: 2 }

      void service.showNativePopupMenu('w1', model, anchor)

      expect(windowManagerMock.getWindow).toHaveBeenCalledWith('w1')
      expect(showNativePopupMenuMock).toHaveBeenCalledWith(window, model, anchor, expect.any(Function))
    })

    it('leaves the window unset for a caller WindowManager does not track', () => {
      void service.showNativePopupMenu(null, {}, undefined)

      expect(windowManagerMock.getWindow).not.toHaveBeenCalled()
      expect(showNativePopupMenuMock).toHaveBeenCalledWith(undefined, {}, undefined, expect.any(Function))
    })

    it('executes executable commands in main through the gate callback', () => {
      const window = { isDestroyed: vi.fn(() => false) } as any
      void service.showNativePopupMenu(null, {}, undefined)
      const executeCommand = showNativePopupMenuMock.mock.calls.at(-1)?.[3] as (command: any, window?: any) => boolean

      // app.window.show has a registered handler and no enablement gate → executable
      const executed = executeCommand('app.window.show', window)

      expect(executed).toBe(true)
      expect(windowServiceMock.toggleMainWindow).toHaveBeenCalledTimes(1)
    })

    it('does not execute disabled commands and reports them as not handled', () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.quick_assistant.enabled', false)
      void service.showNativePopupMenu(null, {}, undefined)
      const executeCommand = showNativePopupMenuMock.mock.calls.at(-1)?.[3] as (command: any, window?: any) => boolean

      const executed = executeCommand('quick_assistant.toggle')

      expect(executed).toBe(false)
      expect(quickAssistantServiceMock.toggleQuickAssistant).not.toHaveBeenCalled()
    })
  })
})
