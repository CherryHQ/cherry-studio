import { MockApplicationUtils } from '@test-mocks/main/application'
import { screen } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// @application, electron, and @logger are globally mocked in tests/main.setup.ts.
import { application } from '@application'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { WindowType } from '@main/core/window/types'
import type { SelectionAction } from '@shared/types/selection'

import { MAIN_LAG_HOOK_PAUSE_MS } from '../mainLagHookPolicy'

const { getApplicationIdMock, platform, platformMock } = vi.hoisted(() => ({
  getApplicationIdMock: vi.fn(() => 'com.kangfenmao.CherryStudio'),
  platform: { isDev: false, isLinux: false, isMac: true, isWin: false },
  platformMock: { isWin: false }
}))

vi.mock('@main/utils/appEdition', () => ({
  getApplicationId: getApplicationIdMock
}))

vi.mock('@main/core/platform', () => ({
  isDev: platform.isDev,
  isLinux: platform.isLinux,
  get isMac() {
    return platform.isMac
  },
  get isWin() {
    return platformMock.isWin
  }
}))

const { SelectionService } = await import('../SelectionService')

// Reach the protected onAllReady/activate without widening the public surface.
type TestableSelectionService = InstanceType<typeof SelectionService> & {
  onAllReady(): void
  activate(): Promise<boolean>
  deactivate(): Promise<boolean>
}

/** Drain the setImmediate queue so the deferred warm-up runs. */
const flushImmediate = () => new Promise((resolve) => setImmediate(resolve))

describe('SelectionService.onAllReady — deferred warm-up', () => {
  let svc: TestableSelectionService
  let prefGet: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    BaseService.resetInstances()
    svc = new SelectionService() as TestableSelectionService
    prefGet = vi.spyOn(application.get('PreferenceService') as { get: (key: string) => unknown }, 'get')
  })

  afterEach(() => {
    BaseService.resetInstances()
    vi.restoreAllMocks()
  })

  /**
   * Wire activate/deactivate to a local flag and expose it through the `isActivated` getter the
   * reconciler reads, so a successful apply actually converges the snapshot (no spin loop). Returns
   * the activate spy.
   */
  const wireActivation = () => {
    let activated = false
    const activate = vi.spyOn(svc, 'activate').mockImplementation(async () => {
      activated = true
      return true
    })
    vi.spyOn(svc, 'deactivate').mockImplementation(async () => {
      activated = false
      return true
    })
    vi.spyOn(svc, 'isActivated', 'get').mockImplementation(() => activated)
    return activate
  }

  /** Fetch the `feature.selection.enabled` change handler that onInit() subscribed. */
  const getEnabledChangeHandler = () => {
    const subscribeChange = (
      application.get('PreferenceService') as unknown as {
        subscribeChange: ReturnType<typeof vi.fn<(...args: any[]) => any>>
      }
    ).subscribeChange
    const handler = subscribeChange.mock.calls.find((call) => call[0] === 'feature.selection.enabled')?.[1] as
      | ((enabled: boolean) => void)
      | undefined
    expect(handler).toBeDefined()
    return handler!
  }

  it('skips activation entirely when the feature is disabled', async () => {
    prefGet.mockReturnValue(false)
    const activate = wireActivation()

    svc.onAllReady()
    await flushImmediate()

    expect(activate).not.toHaveBeenCalled()
  })

  it('stays deactivated when the feature is disabled before the deferred warm-up applies', async () => {
    // Enabled at onAllReady time, so the warm-up is scheduled.
    prefGet.mockImplementation((key) => key === 'feature.selection.enabled')
    const activate = wireActivation()

    await svc._doInit() // registers the `feature.selection.enabled` subscription
    const enabledHandler = getEnabledChangeHandler()

    svc.onAllReady() // enabled → schedules the deferred warm-up

    // The user disables before the deferred warm-up fires. The old code activated unconditionally
    // from the setImmediate; the reconciler re-reads the desired state and never activates.
    enabledHandler(false)

    await flushImmediate()

    expect(activate).not.toHaveBeenCalled()
    expect(svc.isActivated).toBe(false)
  })

  it('suspends the SelectionAction pool when disabled before the deferred warm-up activates', async () => {
    // Disable before the warm-up ever activated: the reconciler settles without deactivate(),
    // so only the subscription's direct suspend stops the eager warmup.
    prefGet.mockImplementation((key) => key === 'feature.selection.enabled')
    const activate = wireActivation()
    const suspendPool = (
      application.get('WindowManager') as unknown as { suspendPool: ReturnType<typeof vi.fn<(...args: any[]) => any>> }
    ).suspendPool

    await svc._doInit()
    expect(suspendPool).not.toHaveBeenCalled()

    svc.onAllReady()
    getEnabledChangeHandler()(false)

    await flushImmediate()

    expect(activate).not.toHaveBeenCalled()
    expect(suspendPool).toHaveBeenCalledWith(WindowType.SelectionAction)
  })

  it('resumes the pool after a rapid disable→enable on an already-active service', async () => {
    // false→true with no yield in between: the reconciler settles without re-running
    // onActivate(), so only the subscription's direct resume undoes the direct suspend.
    prefGet.mockImplementation((key) => key === 'feature.selection.enabled')
    const activate = wireActivation()
    const wm = application.get('WindowManager') as unknown as {
      suspendPool: ReturnType<typeof vi.fn<(...args: any[]) => any>>
      resumePool: ReturnType<typeof vi.fn<(...args: any[]) => any>>
    }

    await svc._doInit()
    svc.onAllReady()
    await flushImmediate() // deferred warm-up activates the service
    expect(svc.isActivated).toBe(true)

    const enabledHandler = getEnabledChangeHandler()
    enabledHandler(false)
    expect(wm.suspendPool).toHaveBeenCalledWith(WindowType.SelectionAction)
    enabledHandler(true)
    expect(wm.resumePool).toHaveBeenCalledWith(WindowType.SelectionAction)

    await flushImmediate()

    // No deactivate/activate cycle ran — the subscription itself restored the pool.
    expect(activate).toHaveBeenCalledTimes(1)
    expect(svc.isActivated).toBe(true)
  })
})

describe('SelectionService.onInit — SelectionAction pool suspension', () => {
  let svc: TestableSelectionService
  let prefGet: ReturnType<typeof vi.spyOn>
  let suspendPool: ReturnType<typeof vi.fn<(...args: any[]) => any>>

  beforeEach(() => {
    vi.clearAllMocks()
    BaseService.resetInstances()
    svc = new SelectionService() as TestableSelectionService
    prefGet = vi.spyOn(application.get('PreferenceService') as { get: (key: string) => unknown }, 'get')
    suspendPool = (
      application.get('WindowManager') as unknown as { suspendPool: ReturnType<typeof vi.fn<(...args: any[]) => any>> }
    ).suspendPool
  })

  afterEach(() => {
    BaseService.resetInstances()
    vi.restoreAllMocks()
  })

  it('suspends both selection window pools when the feature is disabled at boot', async () => {
    // Without the onInit suspend, the eager warmup would pre-create a standby renderer.
    prefGet.mockReturnValue(false)

    await svc._doInit()

    expect(suspendPool).toHaveBeenCalledWith(WindowType.SelectionAction)
    expect(suspendPool).toHaveBeenCalledWith(WindowType.SelectionAgent)
  })
})

describe('SelectionService toolbar sizing contract', () => {
  let svc: InstanceType<typeof SelectionService>
  let prefGet: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    BaseService.resetInstances()
    svc = new SelectionService()
    prefGet = vi.spyOn(application.get('PreferenceService') as { get: (key: string) => unknown }, 'get')
    Object.assign(screen, {
      getDisplayNearestPoint: vi.fn(() => ({
        workArea: { x: 0, y: 0, width: 1280, height: 800 }
      }))
    })
  })

  afterEach(async () => {
    await svc._doDestroy()
    BaseService.resetInstances()
    vi.restoreAllMocks()
  })

  const createToolbarHarness = async (widthCss: number, preferenceZoom: number, actualZoom: number) => {
    prefGet.mockImplementation((key) => (key === 'app.zoom_factor' ? preferenceZoom : false))
    await svc._doInit()
    const toolbarWindow = {
      isDestroyed: vi.fn(() => false),
      webContents: {
        isDestroyed: vi.fn(() => false),
        getZoomFactor: vi.fn(() => actualZoom)
      },
      setBounds: vi.fn(),
      setPosition: vi.fn(),
      setFocusable: vi.fn(),
      setVisibleOnAllWorkspaces: vi.fn(),
      showInactive: vi.fn()
    }
    const access = svc as unknown as {
      toolbarWindow: typeof toolbarWindow
      showToolbarAtPosition: (point: { x: number; y: number }, orientation: 'bottomMiddle', programName: string) => void
    }
    access.toolbarWindow = toolbarWindow
    svc.determineToolbarSize(widthCss, 43)
    const show = () => access.showToolbarAtPosition({ x: 1278, y: 300 }, 'bottomMiddle', 'com.kangfenmao.CherryStudio')

    return { toolbarWindow, show }
  }

  it('fits actual zoom 1.5 when the preference is 1', async () => {
    const { toolbarWindow, show } = await createToolbarHarness(350, 1, 1.5)

    show()

    expect(toolbarWindow.setBounds).toHaveBeenLastCalledWith({ x: 755, y: 300, width: 525, height: 65 })
    expect(toolbarWindow.setPosition).toHaveBeenLastCalledWith(755, 300, false)
  })

  it('rounds fractional dimensions up and keeps the right edge within the work area', async () => {
    const { toolbarWindow, show } = await createToolbarHarness(351, 1.1, 1.1)

    show()

    expect.soft(toolbarWindow.setBounds).toHaveBeenLastCalledWith({ x: 893, y: 300, width: 387, height: 48 })
    const bounds = toolbarWindow.setBounds.mock.lastCall![0]
    expect(bounds.x + bounds.width).toBe(1280)
    expect(toolbarWindow.setPosition).toHaveBeenLastCalledWith(893, 300, false)
  })

  it('fits actual zoom 1 when the preference is 1.5', async () => {
    const { toolbarWindow, show } = await createToolbarHarness(350, 1.5, 1)

    show()

    expect(toolbarWindow.setBounds).toHaveBeenLastCalledWith({ x: 930, y: 300, width: 350, height: 43 })
    expect(toolbarWindow.setPosition).toHaveBeenLastCalledWith(930, 300, false)
  })

  it('reads the new actual zoom on the next show without another size report', async () => {
    const { toolbarWindow, show } = await createToolbarHarness(350, 1, 1)

    show()
    expect(toolbarWindow.setBounds).toHaveBeenLastCalledWith({ x: 930, y: 300, width: 350, height: 43 })

    toolbarWindow.webContents.getZoomFactor.mockReturnValue(1.5)
    show()

    expect(toolbarWindow.setBounds).toHaveBeenLastCalledWith({ x: 755, y: 300, width: 525, height: 65 })
    expect(toolbarWindow.setPosition).toHaveBeenLastCalledWith(755, 300, false)
  })

  it('anchors an exact-fit toolbar at the work-area left edge', async () => {
    const { toolbarWindow, show } = await createToolbarHarness(1280, 1, 1)

    show()

    expect(toolbarWindow.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 300, width: 1280, height: 43 })
    const bounds = toolbarWindow.setBounds.mock.lastCall![0]
    expect(bounds.x + bounds.width).toBe(1280)
    expect(toolbarWindow.setPosition).toHaveBeenLastCalledWith(0, 300, false)
  })
})

describe('SelectionService macOS toolbar', () => {
  const createToolbarHarness = () => {
    const svc = new SelectionService()
    const toolbarWindow = {
      isDestroyed: vi.fn(() => false),
      setBounds: vi.fn(),
      setFocusable: vi.fn(),
      setPosition: vi.fn(),
      setVisibleOnAllWorkspaces: vi.fn(),
      showInactive: vi.fn()
    }
    const access = svc as unknown as {
      toolbarWindow: typeof toolbarWindow
      calculateToolbarPosition: () => { x: number; y: number }
      getToolbarRealSize: () => { toolbarWidth: number; toolbarHeight: number }
      showToolbarAtPosition: (point: { x: number; y: number }, orientation: string, programName: string) => void
    }
    access.toolbarWindow = toolbarWindow
    vi.spyOn(access, 'calculateToolbarPosition').mockReturnValue({ x: 10, y: 20 })
    vi.spyOn(access, 'getToolbarRealSize').mockReturnValue({ toolbarWidth: 100, toolbarHeight: 40 })

    return { access, toolbarWindow }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    BaseService.resetInstances()
  })

  afterEach(() => {
    BaseService.resetInstances()
    vi.restoreAllMocks()
  })

  it.each([
    ['global', 'com.kangfenmao.CherryStudio'],
    ['China', 'com.cherryai.cherrystudio.cn']
  ])('preserves selection inside the %s edition', (_edition, applicationId) => {
    getApplicationIdMock.mockReturnValue(applicationId)
    const { access, toolbarWindow } = createToolbarHarness()

    access.showToolbarAtPosition({ x: 10, y: 20 }, 'bottomLeft', applicationId)

    expect(toolbarWindow.setVisibleOnAllWorkspaces).not.toHaveBeenCalled()
    expect(toolbarWindow.showInactive).toHaveBeenCalledOnce()
  })

  it('treats the other edition as an external app', () => {
    getApplicationIdMock.mockReturnValue('com.kangfenmao.CherryStudio')
    const { access, toolbarWindow } = createToolbarHarness()

    access.showToolbarAtPosition({ x: 10, y: 20 }, 'bottomLeft', 'com.cherryai.cherrystudio.cn')

    expect(toolbarWindow.setFocusable).toHaveBeenCalledWith(false)
    expect(toolbarWindow.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true
    })
    expect(toolbarWindow.showInactive).toHaveBeenCalledOnce()
  })
})

describe('SelectionService main-lag OS hook pause/resume', () => {
  type HookMock = {
    stop: ReturnType<typeof vi.fn>
    start: ReturnType<typeof vi.fn>
    setGlobalFilterMode: ReturnType<typeof vi.fn>
    setFineTunedList: ReturnType<typeof vi.fn>
    setSelectionPassiveMode: ReturnType<typeof vi.fn>
    on: ReturnType<typeof vi.fn>
    off: ReturnType<typeof vi.fn>
    removeAllListeners: ReturnType<typeof vi.fn>
  }

  // Avoid intersecting private SelectionService fields (TS reduces that to never).
  type LagTestable = {
    selectionHook: HookMock | null
    hooksPausedForMainLag: boolean
    mainLagSampleInFlight: boolean
    lastCtrlkeyDownTime: number
    triggerMode: string
    filterMode: string
    filterList: string[]
    isCtrlkeyListenerActive: boolean
    startMainLagHookWatchdog(): void
    stopMainLagHookWatchdog(): void
    pauseOsHooksForMainLag(): void
    resumeOsHooksAfterMainLag(): void
    sampleMainLagForHooks(expectedAt?: number): void
    processTriggerMode(): void
    handleKeyDownCtrlkeyMode(data: { uniKey: string; vkCode: number }): void
    handleMouseWheelCtrlkeyMode(): void
    handleMouseDownCtrlkeyMode(): void
    releaseActivationResources(): void
    isActivated: boolean
  }

  let svc: LagTestable
  let hook: HookMock

  beforeEach(() => {
    vi.clearAllMocks()
    BaseService.resetInstances()
    svc = new SelectionService() as unknown as LagTestable
    hook = {
      stop: vi.fn(() => true),
      start: vi.fn(() => true),
      setGlobalFilterMode: vi.fn(() => true),
      setFineTunedList: vi.fn(() => true),
      setSelectionPassiveMode: vi.fn(() => true),
      on: vi.fn(),
      off: vi.fn(),
      removeAllListeners: vi.fn()
    }
    svc.selectionHook = hook
    svc.triggerMode = 'selected'
    svc.filterMode = 'default'
    svc.filterList = []
    Object.defineProperty(svc, 'isActivated', { configurable: true, get: () => true })
  })

  afterEach(() => {
    platformMock.isWin = false
    BaseService.resetInstances()
    vi.restoreAllMocks()
  })

  it('drops a lag sample queued by the previous activation', async () => {
    // Real bug: a setImmediate sample from the last session still runs after reactivation.
    // Its elapsed time includes the gap, so it pauses the newly started hook.
    platformMock.isWin = true
    let now = 10_000
    vi.spyOn(performance, 'now').mockImplementation(() => now)

    svc.sampleMainLagForHooks()
    svc.releaseActivationResources()
    hook.stop.mockClear()
    now += MAIN_LAG_HOOK_PAUSE_MS

    await flushImmediate()

    expect(hook.stop).not.toHaveBeenCalled()
    expect(svc.hooksPausedForMainLag).toBe(false)

    svc.sampleMainLagForHooks()
    now += MAIN_LAG_HOOK_PAUSE_MS
    await flushImmediate()

    expect(hook.stop).toHaveBeenCalledOnce()
    expect(svc.hooksPausedForMainLag).toBe(true)
  })

  it('counts interval callback delay as main-thread lag without carrying debt forward', async () => {
    platformMock.isWin = true
    let now = 10_000
    let tick: (() => void) | undefined
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const proto = Object.getPrototypeOf(svc)
    vi.spyOn(proto, 'setHookGlobalFilterMode').mockImplementation(() => {})
    vi.spyOn(proto, 'setHookFineTunedList').mockImplementation(() => {})
    vi.spyOn(global, 'setInterval').mockImplementation((callback) => {
      tick = callback
      return { unref: vi.fn() } as unknown as ReturnType<typeof setInterval>
    })

    svc.startMainLagHookWatchdog()
    expect(tick).toBeDefined()

    now += 100 + MAIN_LAG_HOOK_PAUSE_MS
    tick!()
    await flushImmediate()

    expect(hook.stop).toHaveBeenCalledOnce()
    expect(svc.hooksPausedForMainLag).toBe(true)

    now += 100
    tick!()
    await flushImmediate()

    expect(hook.start).toHaveBeenCalledOnce()
    expect(svc.hooksPausedForMainLag).toBe(false)
    svc.stopMainLagHookWatchdog()
  })

  it('uses a monotonic clock for lag samples', async () => {
    platformMock.isWin = true
    let monotonicNow = 10_000
    let wallClockNow = 10_000
    vi.spyOn(performance, 'now').mockImplementation(() => monotonicNow)
    vi.spyOn(Date, 'now').mockImplementation(() => wallClockNow)

    svc.sampleMainLagForHooks()
    wallClockNow += MAIN_LAG_HOOK_PAUSE_MS * 10
    monotonicNow += 1
    await flushImmediate()

    expect(hook.stop).not.toHaveBeenCalled()
    expect(svc.hooksPausedForMainLag).toBe(false)
  })

  it('isolates errors thrown by the deferred lag sample', async () => {
    platformMock.isWin = true
    let now = 10_000
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    vi.spyOn(svc, 'pauseOsHooksForMainLag').mockImplementation(() => {
      throw new Error('pause failed unexpectedly')
    })
    const logError = vi.spyOn(Object.getPrototypeOf(svc), 'logError').mockImplementation(() => undefined)

    svc.sampleMainLagForHooks()
    now += MAIN_LAG_HOOK_PAUSE_MS
    await flushImmediate()

    expect(logError).toHaveBeenCalledWith(
      'Failed to sample main-thread lag for selection hooks:',
      expect.objectContaining({ message: 'pause failed unexpectedly' })
    )
    expect(svc.mainLagSampleInFlight).toBe(false)
  })

  it('stops OS hooks when main-thread lag requires a pause', () => {
    // Real bug: WH_*_LL stay installed while Electron main cannot drain hook callbacks (#20732).
    svc.pauseOsHooksForMainLag()

    expect(hook.stop).toHaveBeenCalledOnce()
    expect(svc.hooksPausedForMainLag).toBe(true)
  })

  it('does not arm the pause latch when stopping hooks fails', () => {
    hook.stop.mockReturnValue(false)

    svc.pauseOsHooksForMainLag()

    expect(svc.hooksPausedForMainLag).toBe(false)
  })

  it('resets an interrupted Ctrl gesture before pausing and after resuming', () => {
    const ctrlKey = { uniKey: 'Control', vkCode: 162 }
    vi.spyOn(Date, 'now').mockReturnValue(10_000)
    svc.triggerMode = 'ctrlkey'

    svc.handleKeyDownCtrlkeyMode(ctrlKey)
    svc.handleMouseWheelCtrlkeyMode()
    expect(svc.lastCtrlkeyDownTime).toBe(-1)

    svc.pauseOsHooksForMainLag()

    expect(svc.lastCtrlkeyDownTime).toBe(0)
    expect(hook.off).toHaveBeenCalledWith('mouse-wheel', svc.handleMouseWheelCtrlkeyMode)
    expect(hook.off).toHaveBeenCalledWith('mouse-down', svc.handleMouseDownCtrlkeyMode)

    // The physical Ctrl release occurs while hooks are stopped and is never delivered.
    hook.off.mockClear()
    svc.resumeOsHooksAfterMainLag()
    svc.handleKeyDownCtrlkeyMode(ctrlKey)

    expect(hook.off).toHaveBeenCalledWith('mouse-wheel', svc.handleMouseWheelCtrlkeyMode)
    expect(hook.off).toHaveBeenCalledWith('mouse-down', svc.handleMouseDownCtrlkeyMode)
    expect(svc.lastCtrlkeyDownTime).toBe(10_000)
  })

  it('restarts OS hooks and restores trigger config after lag recovers', () => {
    svc.hooksPausedForMainLag = true
    const proto = Object.getPrototypeOf(svc)
    const setFilter = vi.spyOn(proto, 'setHookGlobalFilterMode').mockImplementation(() => {})
    const setFineTuned = vi.spyOn(proto, 'setHookFineTunedList').mockImplementation(() => {})

    svc.resumeOsHooksAfterMainLag()

    expect(hook.start).toHaveBeenCalledWith({ debug: false })
    expect(setFilter).toHaveBeenCalledWith('default', [])
    expect(setFineTuned).toHaveBeenCalledOnce()
    expect(hook.setSelectionPassiveMode).toHaveBeenCalledWith(false)
    expect(svc.hooksPausedForMainLag).toBe(false)
  })

  it('does not restart hooks when pause was never armed', () => {
    svc.resumeOsHooksAfterMainLag()

    expect(hook.start).not.toHaveBeenCalled()
    expect(svc.hooksPausedForMainLag).toBe(false)
  })

  it('keeps the pause latch armed when restarting hooks fails', () => {
    svc.hooksPausedForMainLag = true
    hook.start.mockReturnValue(false)

    svc.resumeOsHooksAfterMainLag()

    expect(svc.hooksPausedForMainLag).toBe(true)
  })

  it('clears the lag-pause latch when activation resources are released', () => {
    svc.hooksPausedForMainLag = true

    svc.releaseActivationResources()

    expect(hook.stop).toHaveBeenCalled()
    expect(svc.hooksPausedForMainLag).toBe(false)
  })
})

describe('SelectionService.processAction — agent routing', () => {
  const openAgentWindow = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    BaseService.resetInstances()
    MockApplicationUtils.setService('SelectionAgentWindowService', { open: openAgentWindow })
  })

  afterEach(() => {
    MockApplicationUtils.resetServices()
    BaseService.resetInstances()
  })

  it.each<SelectionAction>([
    { id: 'ask-agent', name: 'Ask Agent', enabled: true, isBuiltIn: true },
    { id: 'user-1', name: 'Research', enabled: true, isBuiltIn: false, runner: 'agent' }
  ])('opens $id in the agent window instead of the action window', (action) => {
    new SelectionService().processAction(action, true)

    expect(openAgentWindow).toHaveBeenCalledWith(action, { anchor: null, isFullScreen: true })
    expect(application.get('WindowManager').open).not.toHaveBeenCalled()
  })

  it('keeps assistant-bound custom actions in the action window', () => {
    const action: SelectionAction = {
      id: 'user-2',
      name: 'Polish',
      enabled: true,
      isBuiltIn: false,
      runner: 'assistant'
    }

    new SelectionService().processAction(action)

    expect(openAgentWindow).not.toHaveBeenCalled()
    expect(application.get('WindowManager').open).toHaveBeenCalledWith(WindowType.SelectionAction, expect.anything())
  })
})

describe('SelectionService.processAction — fullscreen IME', () => {
  const hideMacDockWhileShown = vi.fn()
  const actionWindow = {}
  const getWindow = vi.fn((): object | undefined => actionWindow)

  beforeEach(() => {
    vi.clearAllMocks()
    BaseService.resetInstances()
    getWindow.mockReturnValue(actionWindow)
    MockApplicationUtils.setService('WindowManager', {
      open: vi.fn(() => 'selection-action-window'),
      getWindow,
      behavior: { hideMacDockWhileShown }
    })
  })

  afterEach(() => {
    platform.isMac = true
    MockApplicationUtils.resetServices()
    BaseService.resetInstances()
    vi.restoreAllMocks()
  })

  it.each([
    { isMac: true, fullScreen: true, hidesDock: true },
    { isMac: true, fullScreen: false, hidesDock: false },
    { isMac: false, fullScreen: true, hidesDock: false },
    { isMac: false, fullScreen: false, hidesDock: false }
  ])(
    'applies the existing dock behavior only on macOS fullscreen ($isMac/$fullScreen)',
    ({ isMac, fullScreen, hidesDock }) => {
      platform.isMac = isMac
      const svc = new SelectionService()
      const show = vi
        .spyOn(svc as unknown as { showActionWindow(window: object, fullscreen: boolean): void }, 'showActionWindow')
        .mockImplementation(() => {})

      svc.processAction(
        { id: 'custom-ime', name: 'Explain', enabled: true, isBuiltIn: false, runner: 'assistant', askInput: true },
        fullScreen
      )

      expect(show).toHaveBeenCalledWith(actionWindow, fullScreen)
      if (hidesDock) {
        expect(hideMacDockWhileShown).toHaveBeenCalledExactlyOnceWith('selection-action-window')
        expect(show.mock.invocationCallOrder[0]).toBeLessThan(hideMacDockWhileShown.mock.invocationCallOrder[0])
      } else {
        expect(hideMacDockWhileShown).not.toHaveBeenCalled()
      }
    }
  )

  it('does not apply dock behavior when no action window was created', () => {
    getWindow.mockReturnValue(undefined)
    new SelectionService().processAction(
      { id: 'custom-ime', name: 'Explain', enabled: true, isBuiltIn: false, runner: 'assistant', askInput: true },
      true
    )
    expect(hideMacDockWhileShown).not.toHaveBeenCalled()
  })
})

describe('SelectionService macOS action window', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    BaseService.resetInstances()
    Object.assign(screen, {
      getDisplayNearestPoint: vi.fn(() => ({
        workArea: { x: 0, y: 0, width: 1440, height: 900 }
      })),
      getCursorScreenPoint: vi.fn(() => ({ x: 500, y: 400 }))
    })
  })

  afterEach(() => {
    BaseService.resetInstances()
    vi.restoreAllMocks()
  })

  it.each([false, true])('keeps the invoking Space when showing a recycled panel (fullscreen=%s)', (fullScreen) => {
    vi.useFakeTimers()
    try {
      let activeSpace = 'invoking-space'
      let panelSpace = 'previous-space'
      let visible = false
      const handle = Buffer.alloc(8)
      const svc = new SelectionService() as unknown as {
        nativePanel: { moveToActiveSpace(handle: Buffer): void }
        showActionWindow(actionWindow: unknown, isFullScreen: boolean): void
      }
      svc.nativePanel = {
        moveToActiveSpace: vi.fn((actualHandle) => {
          expect(actualHandle).toBe(handle)
          panelSpace = activeSpace
        })
      }
      const show = () => {
        activeSpace = panelSpace
        visible = true
      }
      const actionWindow = {
        getNativeWindowHandle: () => handle,
        setPosition: vi.fn(),
        setBounds: vi.fn(),
        setFocusable: vi.fn(),
        alwaysOnTop: false,
        isAlwaysOnTop: () => actionWindow.alwaysOnTop,
        setAlwaysOnTop: vi.fn((value: boolean) => {
          actionWindow.alwaysOnTop = value
        }),
        show: vi.fn(show),
        showInactive: vi.fn(show),
        isDestroyed: () => false,
        focus: vi.fn()
      }

      svc.showActionWindow(actionWindow, fullScreen)

      expect(actionWindow.setAlwaysOnTop.mock.calls).toEqual(fullScreen ? [[true]] : [[true], [false]])
      const moveToActiveSpace = vi.mocked(svc.nativePanel.moveToActiveSpace)
      expect(actionWindow.setAlwaysOnTop.mock.invocationCallOrder[0]).toBeLessThan(
        moveToActiveSpace.mock.invocationCallOrder[0]
      )
      const showWindow = fullScreen ? actionWindow.showInactive : actionWindow.show
      expect(moveToActiveSpace.mock.invocationCallOrder[0]).toBeLessThan(showWindow.mock.invocationCallOrder[0])
      if (!fullScreen) {
        expect(showWindow.mock.invocationCallOrder[0]).toBeLessThan(
          actionWindow.setAlwaysOnTop.mock.invocationCallOrder[1]
        )
        expect(actionWindow.isAlwaysOnTop()).toBe(false)
      }
      expect(fullScreen ? actionWindow.show : actionWindow.showInactive).not.toHaveBeenCalled()
      expect(actionWindow.setFocusable.mock.calls).toEqual(fullScreen ? [[false]] : [])
      expect(actionWindow.focus).not.toHaveBeenCalled()
      vi.advanceTimersByTime(49)
      expect(actionWindow.setAlwaysOnTop.mock.calls).toEqual(fullScreen ? [[true]] : [[true], [false]])
      vi.runAllTimers()

      expect(actionWindow.setAlwaysOnTop.mock.calls).toEqual([[true], [false]])
      expect(actionWindow.isAlwaysOnTop()).toBe(false)
      expect(actionWindow.setFocusable.mock.calls).toEqual(fullScreen ? [[false], [true]] : [])
      expect(actionWindow.focus).toHaveBeenCalledTimes(fullScreen ? 1 : 0)
      expect(visible).toBe(true)
      expect(activeSpace).toBe('invoking-space')
      expect(panelSpace).toBe('invoking-space')
    } finally {
      vi.useRealTimers()
    }
  })
})
