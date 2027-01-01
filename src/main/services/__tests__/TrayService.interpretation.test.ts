import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  EN_ZH,
  installRuntime,
  ManualEngine,
  switchPlugin
} from '@main/ai/interpretation/__tests__/interpretationHarness'
import { InterpretationSessionService } from '@main/ai/interpretation/InterpretationSessionService'
import { BaseService } from '@main/core/lifecycle'
import { openRouteInMainWindow } from '@main/services/mainWindowNavigation'

import { TrayService } from '../TrayService'

interface Item {
  readonly label?: string
  readonly enabled?: boolean
  readonly click?: () => void
}

const { shown } = vi.hoisted(() => ({ shown: { menu: [] as unknown[] } }))

vi.mock('electron', () => ({
  Menu: { buildFromTemplate: (template: unknown) => template },
  nativeImage: { createFromPath: () => ({ resize: () => ({}) }) },
  nativeTheme: { shouldUseDarkColors: false },
  Tray: class {
    on() {}
    destroy() {}
    setToolTip() {}
    setContextMenu(menu: unknown[]) {
      shown.menu = menu
    }
  }
}))
vi.mock('@main/core/platform', () => ({ isLinux: true, isMac: false, isWin: false, isPortable: false }))
vi.mock('@main/core/preboot/userDataLocation', () => ({ getNormalizedExecutablePath: () => '/app' }))
vi.mock('@main/utils/appEdition', () => ({ getApplicationId: () => 'app' }))
vi.mock('@main/utils/windowsExecutableSignature', () => ({ isRunningWindowsExecutableSigned: () => true }))
vi.mock('@main/i18n', () => ({ t: (key: string) => key }))
vi.mock('@main/services/mainWindowNavigation', () => ({ openRouteInMainWindow: vi.fn() }))

describe('live interpretation in the tray menu', () => {
  let interpretation: InterpretationSessionService
  let tray: TrayService
  let engine: ManualEngine

  beforeEach(async () => {
    BaseService.resetInstances()
    MockMainPreferenceServiceUtils.resetMocks()
    vi.mocked(openRouteInMainWindow).mockClear()
    installRuntime({
      VoiceSessionService: () => ({ reserveAudio: async () => ({ dispose() {} }) }),
      ComputerUseService: () => ({ getControls: () => [], onControlsChanged: () => ({ dispose() {} }) }),
      InterpretationSessionService: () => interpretation
    })
    MockMainPreferenceServiceUtils.setPreferenceValue('app.tray.enabled', true)
    interpretation = new InterpretationSessionService()
    await interpretation._doInit()
    engine = new ManualEngine('engine')
    interpretation.registerEngine(engine)
    tray = new TrayService()
    await tray._doInit()
    await vi.waitFor(() => expect(shown.menu).not.toEqual([]))
  })

  afterEach(async () => {
    await tray._doStop()
    await interpretation._doStop()
    shown.menu = []
  })

  const phase = () => interpretation.getSnapshot().state.phase
  const items = () =>
    (shown.menu as Item[])
      .filter(({ label }) => label?.startsWith('tray.interpretation.'))
      .map(({ label, enabled = true }) => [label?.split('.').at(-1), enabled])
  const item = (action: string) =>
    (shown.menu as Item[]).find(({ label }) => label === `tray.interpretation.${action}`)!

  it('starts, pauses, resumes and stops, and always offers what is possible now', async () => {
    expect(items()).toEqual([['start', true]])
    const ready = Promise.withResolvers<void>()
    engine.ready = ready.promise

    item('start').click?.()
    await vi.waitFor(() => expect(phase()).toBe('starting'))
    expect(items()).toEqual([
      ['pause', false],
      ['stop', true]
    ])
    ready.resolve()
    await vi.waitFor(() => expect(phase()).toBe('running'))
    expect(items()).toEqual([
      ['pause', true],
      ['stop', true]
    ])
    item('pause').click?.()
    await vi.waitFor(() => expect(phase()).toBe('paused'))
    expect(items()).toEqual([
      ['resume', true],
      ['stop', true]
    ])
    item('resume').click?.()
    await vi.waitFor(() => expect(phase()).toBe('running'))
    item('stop').click?.()
    await vi.waitFor(() => expect(phase()).toBe('stopped'))
    expect(items()).toEqual([['start', true]])
  })

  it('is there only while the plugin is on', () => {
    switchPlugin(false)
    expect(items()).toEqual([])
    switchPlugin(true)
    expect(items()).toEqual([['start', true]])
  })

  it('never does the opposite when the session changed while the menu was open', async () => {
    const start = item('start')
    const { sessionId } = (await interpretation.start({ engineId: 'engine', directions: [EN_ZH] })) as {
      sessionId: string
    }
    await vi.waitFor(() => expect(phase()).toBe('running'))
    const pause = item('pause')
    start.click?.()
    interpretation.pause(sessionId)
    pause.click?.()
    await new Promise((resolve) => setTimeout(resolve))
    expect(phase()).toBe('paused')
  })

  it('opens the page of the plugin when no session can start', async () => {
    engine.info = { ...engine.info, languages: [] }
    item('start').click?.()
    await vi.waitFor(() =>
      expect(openRouteInMainWindow).toHaveBeenCalledExactlyOnceWith('/app/marketplace/plugins/cherry.live-interpreter')
    )
    expect(phase()).toBe('idle')
  })
})
