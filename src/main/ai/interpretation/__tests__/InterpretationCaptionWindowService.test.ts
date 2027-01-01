import { EventEmitter } from 'node:events'

import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import type { Rectangle } from 'electron'
import { screen } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { BaseService, Emitter } from '@main/core/lifecycle'
import { openRouteInMainWindow } from '@main/services/mainWindowNavigation'
import type { CaptionPlace } from '@shared/ai/interpretation'

import { InterpretationCaptionWindowService } from '../InterpretationCaptionWindowService'
import { InterpretationSessionService } from '../InterpretationSessionService'
import { EN_ZH, installRuntime, ManualEngine, segment, switchPlugin } from './interpretationHarness'

vi.mock('@main/services/mainWindowNavigation', () => ({ openRouteInMainWindow: vi.fn() }))

const LAPTOP = { x: 0, y: 0, width: 1440, height: 900 }
const PROJECTOR = { x: 1440, y: 0, width: 1920, height: 1080 }
const WINDOW = 'caption-window'

class FakeWindow extends EventEmitter {
  bounds: Rectangle = { x: 0, y: 0, width: 0, height: 0 }
  visible = false
  zoom = 1
  readonly webContents = Object.assign(new EventEmitter(), { getZoomFactor: () => this.zoom })
  getBounds = () => this.bounds
  setBounds = (bounds: Rectangle) => (this.bounds = bounds)
  isVisible = () => this.visible
  showInactive = () => (this.visible = true)
  raised = 0
  moveTop = () => (this.raised += 1)
  setIgnoreMouseEvents = vi.fn()
  hide() {
    this.visible = false
    this.emit('hide')
  }
}

/** Opens and destroys caption windows the way WindowManager does. */
class FakeWindowManager {
  window?: FakeWindow
  opened = 0
  failure?: Error
  private readonly created = new Emitter<{ id: string; window: FakeWindow }>()
  private readonly destroyed = new Emitter<{ id: string }>()
  onWindowCreatedByType = (_type: string, listener: (managed: { id: string; window: FakeWindow }) => void) =>
    this.created.event(listener)
  onWindowDestroyedByType = (_type: string, listener: (managed: { id: string }) => void) =>
    this.destroyed.event(listener)
  getWindow = () => this.window
  open() {
    if (this.failure) throw this.failure
    this.opened++
    this.window = new FakeWindow()
    this.created.fire({ id: WINDOW, window: this.window })
    return WINDOW
  }
  close() {
    if (!this.window) return
    this.window = undefined
    this.destroyed.fire({ id: WINDOW })
  }
}

describe('InterpretationCaptionWindowService', () => {
  let sessions: InterpretationSessionService
  let captions: InterpretationCaptionWindowService
  let engine: ManualEngine
  let manager: FakeWindowManager
  let displays: Rectangle[]
  let cursor: { x: number; y: number }
  let placed: unknown[]
  let told: CaptionPlace[]
  const displayEvents = new EventEmitter()

  beforeEach(async () => {
    BaseService.resetInstances()
    MockMainCacheServiceUtils.resetMocks()
    MockMainPreferenceServiceUtils.resetMocks()
    displayEvents.removeAllListeners()
    displays = [LAPTOP]
    cursor = { x: 700, y: 400 }
    placed = []
    told = []
    manager = new FakeWindowManager()
    const nearest = ({ x, y }: { x: number; y: number }) => {
      const distance = (area: Rectangle) =>
        Math.hypot(Math.max(area.x - x, 0, x - area.x - area.width), Math.max(area.y - y, 0, y - area.y - area.height))
      return { workArea: displays.reduce((best, area) => (distance(area) < distance(best) ? area : best)) }
    }
    Object.assign(screen, {
      on: displayEvents.on.bind(displayEvents),
      removeListener: displayEvents.removeListener.bind(displayEvents),
      getCursorScreenPoint: () => cursor,
      getDisplayNearestPoint: nearest,
      getDisplayMatching: (box: Rectangle) => nearest({ x: box.x + box.width / 2, y: box.y + box.height / 2 })
    })
    installRuntime({
      VoiceSessionService: () => ({ reserveAudio: async () => ({ dispose: () => {} }) }),
      WindowManager: () => manager,
      InterpretationSessionService: () => sessions,
      IpcApiService: () => ({
        broadcast: (name: string, payload: CaptionPlace) => {
          if (name === 'ai.interpretation.caption_window.place_changed') told.push(payload)
        },
        send: (id: string, name: string, payload: unknown) => placed.push([id, name, payload])
      })
    })
    sessions = new InterpretationSessionService()
    await sessions._doInit()
    captions = new InterpretationCaptionWindowService()
    await captions._doInit()
    engine = new ManualEngine('engine')
    sessions.registerEngine(engine)
  })

  afterEach(async () => {
    await captions._doStop()
    await sessions._doStop()
  })

  const state = () => sessions.getSnapshot().state
  const start = () => sessions.start({ engineId: 'engine', directions: [EN_ZH] })
  const stripAndBox = (height: number, stripHeight = 44) => captions.setLayout(WINDOW, { height, stripHeight })

  async function running() {
    await start()
    await vi.waitFor(() => expect(state().phase).toBe('running'))
    return manager.window!
  }

  describe('staying together with the session', () => {
    it('closes when the plugin is switched off, also after the session has ended', async () => {
      await running()
      switchPlugin(false)
      expect(manager.window).toBeUndefined()
      await vi.waitFor(() => expect(state().phase).toBe('stopped'))

      switchPlugin(true)
      await running()
      await sessions.stop((state() as { sessionId: string }).sessionId)
      expect(manager.window).toBeDefined()
      switchPlugin(false)
      expect(manager.window).toBeUndefined()
    })

    it('opens with the session and reuses the window for the next one', async () => {
      const window = await running()
      expect(window.visible).toBe(true)
      const { sessionId } = state() as { sessionId: string }
      await sessions.stop(sessionId)
      expect(manager.window).toBe(window)

      await running()
      expect(manager.window).toBe(window)
      expect(manager.opened).toBe(1)
    })

    it('lets the utterance finish and stops when the window is closed', async () => {
      await running()
      manager.close()
      await vi.waitFor(() => expect(state().phase).toBe('stopped'))
      expect(engine.run.stop).toHaveBeenCalledOnce()
      expect(manager.window).toBeUndefined()
    })

    it('keeps the text after the window is closed, until the next session starts', async () => {
      await running()
      const said = segment('a', 1, ['Hello'], { translation: ['你好'], final: true })
      engine.emit({ type: 'segment', segment: said })
      manager.close()
      await vi.waitFor(() => expect(state().phase).toBe('stopped'))
      expect(sessions.getSnapshot().segments).toEqual([said])

      await running()
      expect(sessions.getSnapshot().segments).toEqual([])
    })

    it('stops a paused session when the window is closed', async () => {
      await running()
      const { sessionId } = state() as { sessionId: string }
      sessions.pause(sessionId)
      manager.close()
      await vi.waitFor(() => expect(state().phase).toBe('stopped'))
    })

    it.each([
      ['its renderer crashes', (w: FakeWindow) => w.webContents.emit('render-process-gone', {}, { reason: 'crashed' })],
      ['its page fails to load', (w: FakeWindow) => w.webContents.emit('did-fail-load', {}, -6, 'NOT_FOUND', '', true)]
    ])('closes the window and stops when %s', async (_name, lose) => {
      lose(await running())
      await vi.waitFor(() => expect(state().phase).toBe('stopped'))
      expect(manager.window).toBeUndefined()
    })

    it('pauses when the window is hidden and shows it again when the session continues', async () => {
      const window = await running()
      window.hide()
      expect(state()).toMatchObject({ phase: 'paused', reason: 'user' })
      expect(window.visible).toBe(false)

      sessions.resume((state() as { sessionId: string }).sessionId)
      expect(window.visible).toBe(true)
    })

    it('stops when the window is hidden before the session can be paused', async () => {
      engine.ready = new Promise(() => {})
      await start()
      manager.window!.hide()
      await vi.waitFor(() => expect(state().phase).toBe('stopped'))
    })

    it('does not leave a session listening when the window cannot open', async () => {
      manager.failure = new Error('no window')
      await start()
      await vi.waitFor(() => expect(state().phase).toBe('stopped'))
    })
  })

  describe('opened with the icon', () => {
    beforeEach(() => {
      vi.mocked(openRouteInMainWindow).mockClear()
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.interpretation.engine', 'engine')
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.interpretation.languages', {
        first: 'en',
        second: 'zh',
        twoWay: false
      })
    })
    const sessionId = () => (state() as { sessionId: string }).sessionId

    it('starts a session, and never ends it with another click', async () => {
      await captions.openSession()
      await vi.waitFor(() => expect(state().phase).toBe('running'))
      const first = sessionId()
      expect(manager.window!.raised).toBe(0)

      await captions.openSession()
      expect(state()).toMatchObject({ phase: 'running', sessionId: first })
      expect(manager.window!.raised).toBe(1)

      await sessions.stop(first)
      await captions.openSession()
      await vi.waitFor(() => expect(state().phase).toBe('running'))
      expect(sessionId()).not.toBe(first)
    })

    it('shows the captions of a paused session, but does not listen again', async () => {
      const window = await running()
      window.hide()
      await captions.openSession()
      expect(window.visible).toBe(true)
      expect(state().phase).toBe('paused')
    })

    it('starts one session after a double click', async () => {
      await Promise.all([captions.openSession(), captions.openSession()])
      await vi.waitFor(() => expect(state().phase).toBe('running'))
      expect(manager.opened).toBe(1)
      expect(openRouteInMainWindow).not.toHaveBeenCalled()
    })
  })

  describe('placing the captions', () => {
    it('starts at the bottom centre of the display with the pointer', async () => {
      displays = [LAPTOP, PROJECTOR]
      cursor = { x: 2000, y: 500 }
      const window = await running()
      const placement = stripAndBox(100)

      // The strip is above the captions, whose bottom edge stays 16 pixels from the edge of the work area.
      expect(window.bounds).toEqual({ x: 1800, y: 1080 - 16 - 100 - 44, width: 1200, height: 144 })
      expect(placement).toEqual({ stripSide: 'above', stripHeight: 44, maxCaptionHeight: 594, widthPercent: 63 })
    })

    it('keeps the edge nearest to the screen edge when the height changes', async () => {
      const window = await running()
      const captionsAt = (stripHeight: number) => {
        const { y, height } = window.bounds
        return stripHeight ? { top: y + stripHeight, bottom: y + height } : { top: y, bottom: y + height }
      }
      stripAndBox(100)
      const { bottom } = captionsAt(44)
      stripAndBox(240, 300)
      expect(captionsAt(300)).toEqual({ top: bottom - 240, bottom })

      captions.moveBy(WINDOW, { x: 0, y: -100 })
      for (let i = 0; i < 9; i++) captions.moveBy(WINDOW, { x: 0, y: -100 })
      expect(stripAndBox(100)).toMatchObject({ stripSide: 'below' })
      expect(window.bounds).toMatchObject({ y: 0, height: 144 })
      stripAndBox(200)
      expect(window.bounds).toMatchObject({ y: 0, height: 244 })
    })

    it('follows the pointer, returns inside the display and opens there next time', async () => {
      const window = await running()
      stripAndBox(100)
      const before = window.bounds
      captions.drag(WINDOW, 'start')
      cursor = { x: cursor.x - 50, y: cursor.y - 60 }
      captions.drag(WINDOW, 'move')
      expect(window.bounds).toEqual({ ...before, x: before.x - 50, y: before.y - 60 })

      cursor = { x: cursor.x + 3000, y: cursor.y - 700 }
      captions.drag(WINDOW, 'move')
      captions.drag(WINDOW, 'end')
      const dropped = { x: 1440 - 922, y: 24, width: 922, height: 144 }
      expect(window.bounds).toEqual(dropped)
      expect(placed.at(-1)).toEqual([
        WINDOW,
        'ai.interpretation.caption_window.placed',
        { stripSide: 'below', stripHeight: 44, maxCaptionHeight: 495, widthPercent: 64 }
      ])

      captions.drag(WINDOW, 'move')
      expect(window.bounds).toEqual(dropped)

      manager.close()
      await vi.waitFor(() => expect(state().phase).toBe('stopped'))
      const next = await running()
      stripAndBox(100)
      expect(next.bounds).toEqual(dropped)
    })

    it('stays where it is after a press that was no drag', async () => {
      const window = await running()
      stripAndBox(100)
      const before = window.bounds
      captions.drag(WINDOW, 'start')
      cursor = { x: cursor.x + 3, y: cursor.y }
      captions.drag(WINDOW, 'cancel')
      captions.drag(WINDOW, 'move')
      expect(window.bounds).toEqual(before)
    })

    it('stays under the pointer when the page asks for more room during a drag', async () => {
      const window = await running()
      stripAndBox(100)
      captions.drag(WINDOW, 'start')
      cursor = { x: cursor.x + 50, y: cursor.y - 100 }
      captions.drag(WINDOW, 'move')
      const { x, y } = window.bounds
      stripAndBox(100, 60)
      expect(window.bounds).toMatchObject({ x, y: y - 16 })
    })

    it('moves into a remaining display and back when the unplugged one returns', async () => {
      displays = [LAPTOP, PROJECTOR]
      application
        .get('CacheService')
        .setPersist('interpretation.caption_box', { x: 2100, y: 900, width: 1200, height: 100 })
      const window = await running()
      stripAndBox(100)
      const chosen = window.bounds
      expect(chosen).toEqual({ x: 2100, y: 856, width: 1200, height: 144 })

      displays = [LAPTOP]
      displayEvents.emit('display-removed')
      expect(window.bounds).toEqual({ x: 1440 - 922, y: 900 - 144, width: 922, height: 144 })

      displays = [LAPTOP, PROJECTOR]
      displayEvents.emit('display-added')
      expect(window.bounds).toEqual(chosen)
    })

    it('makes no more room beside the captions than the display has', async () => {
      const window = await running()
      stripAndBox(100)
      const { y, height } = window.bounds
      expect(stripAndBox(100, 2_000)).toMatchObject({ stripSide: 'above', stripHeight: 784 })
      expect(window.bounds).toMatchObject({ y: 0, height: y + height })
    })

    it('measures in the zoomed pixels of the page', async () => {
      const window = await running()
      window.zoom = 1.5
      expect(stripAndBox(100)).toMatchObject({ maxCaptionHeight: 330 })
      expect(window.bounds).toMatchObject({ height: 150 + 66 })
    })

    it('hands clicks to the application behind, but still hears where the pointer is', async () => {
      const window = await running()
      captions.passClicks(WINDOW, true)
      expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true })
      captions.passClicks(WINDOW, false)
      expect(window.setIgnoreMouseEvents.mock.lastCall?.[0]).toBe(false)
    })

    describe('chosen in the settings', () => {
      const HALF = { box: { x: 16, y: 16, width: 720, height: 100 }, width: 50 }

      it('is where the next session opens, at the chosen share of its display', async () => {
        expect(captions.getPlace()).toMatchObject({ workArea: LAPTOP, width: null, moved: false })
        const place = await captions.setPlace(HALF)
        expect(place).toEqual({ workArea: LAPTOP, anchor: HALF.box, width: 50, moved: true })
        expect(captions.getPlace()).toEqual(place)

        const window = await running()
        stripAndBox(100)
        expect(window.bounds).toEqual({ x: 16, y: 16, width: 720, height: 144 })
      })

      it('moves the open window at once and returns to the display with the pointer', async () => {
        displays = [LAPTOP, PROJECTOR]
        const window = await running()
        stripAndBox(100)
        await captions.setPlace({ ...HALF, box: { ...HALF.box, x: 2000, width: 960 } })
        expect(window.bounds).toEqual({ x: 2000, y: 16, width: 960, height: 144 })
        expect(placed.at(-1)).toMatchObject([WINDOW, 'ai.interpretation.caption_window.placed', { stripSide: 'below' }])

        expect(await captions.setPlace({ box: null, width: null })).toMatchObject({ workArea: LAPTOP, moved: false })
        expect(window.bounds).toEqual({ x: 259, y: 900 - 16 - 100 - 44, width: 922, height: 144 })
        expect(application.get('CacheService').getPersist('interpretation.caption_box')).toBeNull()
      })

      it('stays inside the display', async () => {
        const { anchor } = await captions.setPlace({ box: { x: 1300, y: 850, width: 720, height: 100 }, width: 100 })
        expect(anchor).toEqual({ x: 0, y: 800, width: 1440, height: 100 })
      })

      it('tells every window where the captions went, also when someone drags them', async () => {
        await running()
        stripAndBox(100)
        await captions.setPlace(HALF)
        captions.moveBy(WINDOW, { x: 30, y: 0 })
        captions.drag(WINDOW, 'start')
        cursor = { x: cursor.x + 20, y: cursor.y }
        captions.drag(WINDOW, 'move')
        captions.drag(WINDOW, 'end')
        expect(told.map(({ anchor }) => anchor.x)).toEqual([16, 46, 66])
      })
    })

    describe('pulling a side', () => {
      const AT = { x: 200, y: 300, width: 720, height: 100 }
      const width = () => application.get('PreferenceService').get('feature.interpretation.caption.width')
      const pull = (side: 'left' | 'right', ...steps: readonly ('start' | 'move' | 'end' | 'cancel')[]) =>
        Promise.all(steps.map((step) => captions.dragSide(WINDOW, { side, step })))

      async function placedAt(box: Rectangle) {
        const window = await running()
        stripAndBox(100)
        await captions.setPlace({ box, width: 50 })
        told.length = 0
        return window
      }

      it('follows the pointer, and keeps the width and the place when it lets go', async () => {
        const window = await placedAt(AT)
        const { y, height } = window.bounds
        await pull('left', 'start')
        cursor = { x: cursor.x - 144, y: cursor.y + 50 }
        await pull('left', 'move')
        expect(window.bounds).toEqual({ x: 56, y, width: 864, height })
        // The page measures itself again at every width.
        expect(stripAndBox(100)).toMatchObject({ widthPercent: 60 })
        expect(window.bounds).toEqual({ x: 56, y, width: 864, height })
        expect([width(), told]).toEqual([50, []])

        cursor = { x: cursor.x + 72, y: cursor.y }
        await pull('left', 'end')
        expect(window.bounds).toEqual({ x: 128, y, width: 792, height })
        expect(width()).toBe(55)
        expect(told).toEqual([{ workArea: LAPTOP, anchor: { ...AT, x: 128, width: 792 }, width: 55, moved: true }])
        expect(placed.at(-1)).toMatchObject([WINDOW, 'ai.interpretation.caption_window.placed', { widthPercent: 55 }])

        cursor = { x: 0, y: 0 }
        await pull('left', 'move')
        expect(window.bounds).toMatchObject({ x: 128, width: 792 })
      })

      it('changes nothing after a press that was no drag', async () => {
        const window = await placedAt(AT)
        const before = window.bounds
        await pull('right', 'start')
        cursor = { x: cursor.x + 3, y: cursor.y }
        await pull('right', 'cancel', 'move', 'end')
        expect(window.bounds).toEqual(before)
        expect([width(), told]).toEqual([50, []])
      })

      it('lets go when the session ends and its card takes the place of the captions', async () => {
        const window = await placedAt(AT)
        await pull('right', 'start')
        cursor = { x: cursor.x + 144, y: cursor.y }
        await pull('right', 'move')
        captions.setLayout(WINDOW, { width: 560, height: 120, stripHeight: 0 })
        const card = window.bounds
        expect(card).toMatchObject({ x: 200 + (720 - 560) / 2, width: 560 })
        await pull('right', 'move', 'end')
        expect(window.bounds).toEqual(card)
        expect(width()).toBe(50)
      })

      it('takes steps from the keyboard, each from where the last one ended', async () => {
        const window = await placedAt(AT)
        for (const percent of [1, 1, 5, -2]) await captions.widenBy(WINDOW, percent)
        expect(window.bounds).toMatchObject({ x: 200, width: 792 })
        expect(width()).toBe(55)
        await captions.widenBy(WINDOW, -100)
        expect(window.bounds).toMatchObject({ x: 200, width: 461 })
        await captions.widenBy(WINDOW, 100)
        expect(window.bounds).toMatchObject({ x: 0, width: 1440 })
        expect(width()).toBe(100)
      })
    })

    it('ignores every window but its own', async () => {
      const window = await running()
      stripAndBox(100)
      const before = window.bounds
      for (const sender of [null, 'other-window']) {
        expect(captions.setLayout(sender, { height: 300, stripHeight: 0 })).toBeNull()
        captions.drag(sender, 'start')
        captions.moveBy(sender, { x: 10, y: 10 })
        await captions.widenBy(sender, 10)
        await captions.dragSide(sender, { side: 'left', step: 'start' })
        cursor = { x: cursor.x + 200, y: cursor.y }
        await captions.dragSide(sender, { side: 'left', step: 'end' })
        captions.passClicks(sender, true)
      }
      expect(window.bounds).toEqual(before)
      expect(window.setIgnoreMouseEvents).not.toHaveBeenCalled()
    })
  })
})
