import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  appGetPath: vi.fn(() => 'C:\\Program Files\\Cherry Studio\\Cherry Studio.exe'),
  applicationId: vi.fn(() => 'com.kangfenmao.CherryStudio'),
  createFromPath: vi.fn(),
  normalizedExecutablePath: vi.fn(() => 'C:\\Program Files\\Cherry Studio\\Cherry Studio.exe'),
  platform: { isLinux: false, isMac: false, isPortable: false, isWin: true },
  preferenceGet: vi.fn((key: string) => key === '__never__'),
  resizeImage: vi.fn(),
  runningExecutableSigned: vi.fn(() => true),
  setTemplateImage: vi.fn(),
  showMainWindow: vi.fn(),
  showQuickAssistant: vi.fn(),
  trayConstructor: vi.fn(),
  trayInstances: [] as Array<{ on: ReturnType<typeof vi.fn> }>,
  traySetImage: vi.fn()
}))

vi.mock('electron', () => ({
  app: { getPath: mocks.appGetPath },
  Menu: { buildFromTemplate: vi.fn(() => ({})) },
  nativeImage: {
    createFromPath: mocks.createFromPath
  },
  nativeTheme: { shouldUseDarkColors: false },
  Tray: class {
    constructor(...args: unknown[]) {
      mocks.trayConstructor(...args)
      mocks.trayInstances.push(this as unknown as { on: ReturnType<typeof vi.fn> })
    }

    on = vi.fn()
    setContextMenu = vi.fn()
    setImage = mocks.traySetImage
    setToolTip = vi.fn()
  }
}))

vi.mock('@application', () => ({
  application: {
    get: vi.fn((name: string) =>
      name === 'PreferenceService'
        ? { get: mocks.preferenceGet }
        : name === 'ComputerUseService'
          ? { getControls: () => [], onControlsChanged: () => ({ dispose() {} }) }
          : name === 'MainWindowService'
            ? { showMainWindow: mocks.showMainWindow }
            : name === 'QuickAssistantService'
              ? { showQuickAssistant: mocks.showQuickAssistant }
              : {}
    )
  }
}))

vi.mock('@main/core/lifecycle', () => ({
  BaseService: class {},
  DependsOn: () => () => {},
  Injectable: () => () => {},
  Phase: { WhenReady: 'whenReady' },
  ServicePhase: () => () => {}
}))

vi.mock('@main/core/platform', () => mocks.platform)
vi.mock('@main/core/preboot/userDataLocation', () => ({
  getNormalizedExecutablePath: mocks.normalizedExecutablePath
}))
vi.mock('@main/i18n', () => ({ t: (key: string) => key }))
vi.mock('@main/utils/appEdition', () => ({ getApplicationId: mocks.applicationId }))
vi.mock('@main/utils/windowsExecutableSignature', () => ({
  isRunningWindowsExecutableSigned: mocks.runningExecutableSigned
}))

import { TrayService } from '../TrayService'

function activateTray() {
  const service = new TrayService()
  ;(service as unknown as { onActivate: () => void }).onActivate()
}

describe('TrayService', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.trayInstances.length = 0
    mocks.preferenceGet.mockImplementation((key: string) => key === '__never__')
    const resized = { setTemplateImage: mocks.setTemplateImage }
    mocks.resizeImage.mockReturnValue(resized)
    mocks.createFromPath.mockReturnValue({ resize: mocks.resizeImage })
    mocks.appGetPath.mockReturnValue('C:\\Program Files\\Cherry Studio\\Cherry Studio.exe')
    mocks.normalizedExecutablePath.mockReturnValue('C:\\Program Files\\Cherry Studio\\Cherry Studio.exe')
    mocks.applicationId.mockReturnValue('com.kangfenmao.CherryStudio')
    mocks.platform.isWin = true
    mocks.platform.isMac = false
    mocks.platform.isLinux = false
    mocks.platform.isPortable = false
    mocks.runningExecutableSigned.mockReturnValue(true)
    delete process.env.PORTABLE_EXECUTABLE_DIR
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('uses a stable tray identity for restarts from the same Windows executable path', () => {
    activateTray()
    const firstGuid = mocks.trayConstructor.mock.calls[0][1]

    activateTray()
    const secondGuid = mocks.trayConstructor.mock.calls[1][1]

    expect(firstGuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(secondGuid).toBe(firstGuid)
  })

  it('uses a new identity when the Windows executable path changes', () => {
    activateTray()
    const firstGuid = mocks.trayConstructor.mock.calls[0][1]

    mocks.appGetPath.mockReturnValue('D:\\Portable Apps\\Cherry Studio.exe')
    mocks.normalizedExecutablePath.mockReturnValue('D:\\Portable Apps\\Cherry Studio.exe')
    activateTray()

    expect(mocks.trayConstructor.mock.calls[1][1]).not.toBe(firstGuid)
  })

  it('omits the Windows tray identity for unsigned portable builds', () => {
    mocks.platform.isPortable = true
    mocks.runningExecutableSigned.mockReturnValue(false)

    activateTray()

    expect(mocks.trayConstructor.mock.calls[0]).toHaveLength(1)
  })

  it('uses a stable tray identity for portable Windows when the runtime exe path changes', () => {
    vi.stubEnv('PORTABLE_EXECUTABLE_DIR', 'C:\\Users\\alice\\scoop\\apps\\cherry-studio\\current')
    mocks.platform.isPortable = true
    mocks.runningExecutableSigned.mockReturnValue(true)
    mocks.normalizedExecutablePath.mockReturnValue(
      'C:\\Users\\alice\\scoop\\apps\\cherry-studio\\current\\cherry-studio-portable.exe'
    )
    mocks.appGetPath
      .mockReturnValueOnce('C:\\Temp\\updater-cache\\app-1\\Cherry Studio.exe')
      .mockReturnValueOnce('C:\\Temp\\updater-cache\\app-2\\Cherry Studio.exe')

    activateTray()
    const firstGuid = mocks.trayConstructor.mock.calls[0][1]

    activateTray()
    const secondGuid = mocks.trayConstructor.mock.calls[1][1]

    expect(firstGuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(secondGuid).toBe(firstGuid)
  })

  it('uses a new portable tray identity when the portable install root moves', () => {
    vi.stubEnv('PORTABLE_EXECUTABLE_DIR', 'D:\\PortableApps\\CherryStudio')
    mocks.platform.isPortable = true
    mocks.runningExecutableSigned.mockReturnValue(true)
    mocks.normalizedExecutablePath.mockReturnValueOnce('D:\\PortableApps\\CherryStudio\\cherry-studio-portable.exe')

    activateTray()
    const firstGuid = mocks.trayConstructor.mock.calls[0][1]

    vi.stubEnv('PORTABLE_EXECUTABLE_DIR', 'E:\\Apps\\CherryStudio')
    mocks.normalizedExecutablePath.mockReturnValueOnce('E:\\Apps\\CherryStudio\\cherry-studio-portable.exe')
    activateTray()

    expect(mocks.trayConstructor.mock.calls[1][1]).not.toBe(firstGuid)
  })

  it('does not pass a Windows tray identity on macOS or Linux', () => {
    mocks.platform.isWin = false
    mocks.platform.isMac = true
    activateTray()
    mocks.platform.isMac = false
    mocks.platform.isLinux = true
    activateTray()

    expect(mocks.trayConstructor.mock.calls.map((call) => call.length)).toEqual([1, 1])
  })

  it('keeps tray identities separate between Cherry editions', () => {
    activateTray()
    const globalGuid = mocks.trayConstructor.mock.calls[0][1]

    mocks.applicationId.mockReturnValue('com.cherryai.cherrystudio.cn')
    activateTray()

    expect(mocks.trayConstructor.mock.calls[1][1]).not.toBe(globalGuid)
  })

  it('decodes and marks the macOS template tray icon once before constructing Tray', () => {
    mocks.platform.isWin = false
    mocks.platform.isMac = true

    activateTray()

    expect(mocks.createFromPath).toHaveBeenCalledOnce()
    expect(mocks.resizeImage).toHaveBeenCalledWith({ width: 16, height: 16 })
    expect(mocks.setTemplateImage).toHaveBeenCalledWith(true)
    expect(mocks.trayConstructor.mock.calls[0][0]).toEqual({ setTemplateImage: mocks.setTemplateImage })
    expect(mocks.traySetImage).not.toHaveBeenCalled()
  })

  it('constructs the Windows tray from the icon path without redundant decoding or setImage', () => {
    activateTray()

    expect(mocks.createFromPath).not.toHaveBeenCalled()
    expect(mocks.traySetImage).not.toHaveBeenCalled()
  })

  it('restores the main window on both single-click and double-click (#26960)', () => {
    activateTray()

    const tray = mocks.trayInstances.at(-1)
    expect(tray).toBeDefined()
    const calls = tray!.on.mock.calls as Array<[string, (...args: unknown[]) => void]>
    const events = calls.map(([event]) => event)
    expect(events).toContain('click')
    expect(events).toContain('double-click')

    const click = calls.find(([event]) => event === 'click')?.[1]
    const doubleClick = calls.find(([event]) => event === 'double-click')?.[1]
    expect(click).toBeDefined()
    expect(doubleClick).toBeDefined()

    const handlers = [
      ['click', click!],
      ['double-click', doubleClick!]
    ] as const

    // Default preferences: BOTH callbacks restore the main window. Exercising
    // each callback separately fails if either registration is disconnected
    // or routed elsewhere (e.g. double-click exclusively to Quick Assistant).
    mocks.preferenceGet.mockImplementation(() => false)
    for (const [, handler] of handlers) {
      mocks.showMainWindow.mockClear()
      mocks.showQuickAssistant.mockClear()
      handler()
      expect(mocks.showMainWindow).toHaveBeenCalledTimes(1)
      expect(mocks.showQuickAssistant).not.toHaveBeenCalled()
    }

    // Quick Assistant routing: BOTH callbacks open the assistant instead.
    mocks.preferenceGet.mockImplementation((key: string) =>
      key === 'feature.quick_assistant.enabled' || key === 'feature.quick_assistant.click_tray_to_show' ? true : false
    )
    for (const [, handler] of handlers) {
      mocks.showMainWindow.mockClear()
      mocks.showQuickAssistant.mockClear()
      handler()
      expect(mocks.showQuickAssistant).toHaveBeenCalledTimes(1)
      expect(mocks.showMainWindow).not.toHaveBeenCalled()
    }
  })
})
