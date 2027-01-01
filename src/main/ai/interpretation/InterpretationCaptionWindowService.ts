import type { BrowserWindow, Rectangle } from 'electron'
import { screen } from 'electron'

import { application } from '@application'
import { loggerService } from '@logger'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { WindowType } from '@main/core/window/types'
import {
  type CaptionPlace,
  type CaptionWindowPlacement,
  type InterpretationPhase,
  type InterpretationSessionState
} from '@shared/ai/interpretation'
import type { InputFor } from '@shared/ipc/types'
import {
  captionBoxMaxHeight,
  captionBoxWidth,
  captionStripSide,
  defaultCaptionBox,
  placeCaptionBox,
  pullCaptionBoxSide
} from '@shared/utils/interpretationCaption'

import { captionStripRoom, captionWindowBounds } from './captionWindowBounds'

const logger = loggerService.withContext('InterpretationCaptionWindowService')

/** Until the renderer has measured its captions. */
const INITIAL_HEIGHT = 160
/** Phases in which the session listens or is about to. */
const LISTENING_PHASES: readonly InterpretationPhase[] = ['starting', 'running', 'switching', 'reconnecting']
/** Phases in which nothing is left to show but the text. */
const ENDED_PHASES: readonly InterpretationPhase[] = ['idle', 'stopped', 'failed']

type Layout = InputFor<'ai.interpretation.caption_window.set_layout'>
type CaptionView = {
  readonly id: string
  readonly window: BrowserWindow
  /** The box as last chosen. The visible one is derived from it, so it returns when a display comes back. */
  anchor: Rectangle
  /** The box on the screen. */
  box: Rectangle
  layout: Layout
  /** Pointer position inside the box while it is pressed. */
  grip?: { readonly x: number; readonly y: number }
  /** Where the pointer took one side of the box, the box as it was then, and the width since. */
  pull?: { readonly x: number; readonly from: Rectangle; readonly width?: number }
}

/**
 * Keeps the caption window and the session together, so that nothing listens without a visible sign: the window
 * opens when a session starts, closing it stops the session, and hiding it pauses the session. Switching the
 * plugin off closes it.
 */
@Injectable('InterpretationCaptionWindowService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['WindowManager', 'InterpretationSessionService'])
export class InterpretationCaptionWindowService extends BaseService {
  private view?: CaptionView
  private session: InterpretationSessionState = { phase: 'idle' }

  protected override onInit(): void {
    const wm = application.get('WindowManager')
    this.registerDisposable(
      application.get('InterpretationSessionService').onStateChanged((state) => this.follow(state))
    )
    this.registerDisposable(
      wm.onWindowCreatedByType(WindowType.InterpretationCaption, ({ id, window }) => this.watch(id, window))
    )
    this.registerDisposable(
      wm.onWindowDestroyedByType(WindowType.InterpretationCaption, () => {
        this.view = undefined
        this.stopSession()
      })
    )
    this.registerDisposable(
      application.get('PreferenceService').subscribeChange('feature.interpretation.enabled', (enabled) => {
        if (this.view && !enabled) wm.close(this.view.id)
      })
    )

    const onDisplayChange = () => {
      if (this.view) this.announce(this.view, this.place(this.view))
    }
    screen.on('display-added', onDisplayChange)
    screen.on('display-removed', onDisplayChange)
    screen.on('display-metrics-changed', onDisplayChange)
    this.registerDisposable(() => {
      screen.removeListener('display-added', onDisplayChange)
      screen.removeListener('display-removed', onDisplayChange)
      screen.removeListener('display-metrics-changed', onDisplayChange)
    })
  }

  /** For the icon of the plugin: starts a session, or brings the captions of the active one to the front. */
  async openSession(): Promise<void> {
    if (!ENDED_PHASES.includes(this.session.phase)) this.show().moveTop()
    else await application.get('InterpretationSessionService').startSaved()
  }

  setLayout(senderId: string | null, layout: Layout): CaptionWindowPlacement | null {
    const view = this.viewOf(senderId)
    if (!view) return null
    view.layout = layout
    // The card of a session that has ended has no sides to pull.
    if (layout.width !== undefined) view.pull = undefined
    return this.place(view)
  }

  drag(senderId: string | null, step: InputFor<'ai.interpretation.caption_window.drag'>): void {
    const view = this.viewOf(senderId)
    if (!view) return
    const cursor = screen.getCursorScreenPoint()
    if (step === 'start') view.grip = { x: cursor.x - view.box.x, y: cursor.y - view.box.y }
    if (step === 'cancel') view.grip = undefined
    if (!view.grip || step === 'start') return
    const box = { ...view.box, x: cursor.x - view.grip.x, y: cursor.y - view.grip.y }
    if (step === 'end') {
      view.grip = undefined
      this.moveTo(view, box)
      this.tellPlace()
    } else {
      // The strip keeps its side until the drag ends, so nothing jumps under the pointer.
      const bounds = view.window.getBounds()
      view.window.setBounds({ ...bounds, x: bounds.x + box.x - view.box.x, y: bounds.y + box.y - view.box.y })
      view.box = box
    }
  }

  async dragSide(
    senderId: string | null,
    { side, step }: InputFor<'ai.interpretation.caption_window.drag_side'>
  ): Promise<void> {
    const view = this.viewOf(senderId)
    if (!view) return
    const { x } = screen.getCursorScreenPoint()
    const { pull } = view
    view.pull = step === 'start' ? { x, from: view.box } : undefined
    if (!pull || step === 'start' || step === 'cancel') return
    const { workArea } = screen.getDisplayMatching(pull.from)
    const { box, width } = pullCaptionBoxSide(pull.from, side, x - pull.x, workArea)
    if (step === 'end') {
      await this.setPlace({ box, width })
      return
    }
    view.pull = { ...pull, width }
    if (width === pull.width) return
    view.window.setBounds({ ...view.window.getBounds(), x: box.x, width: box.width })
    view.box = box
  }

  async widenBy(
    senderId: string | null,
    percent: InputFor<'ai.interpretation.caption_window.widen_by'>
  ): Promise<void> {
    const view = this.viewOf(senderId)
    if (!view) return
    const { workArea } = screen.getDisplayMatching(view.box)
    await this.setPlace(pullCaptionBoxSide(view.box, 'right', (workArea.width * percent) / 100, workArea))
  }

  moveBy(senderId: string | null, offset: InputFor<'ai.interpretation.caption_window.move_by'>): void {
    const view = this.viewOf(senderId)
    if (!view) return
    this.moveTo(view, { ...view.box, x: view.box.x + offset.x, y: view.box.y + offset.y })
    this.tellPlace()
  }

  getPlace(): CaptionPlace {
    const chosen = this.chosenBox()
    const anchor = this.view?.anchor ?? chosen ?? this.usualBox()
    return {
      workArea: screen.getDisplayMatching(anchor).workArea,
      anchor,
      width: this.chosenWidth(),
      moved: chosen !== null
    }
  }

  async setPlace({ box, width }: InputFor<'ai.interpretation.caption_window.set_place'>): Promise<CaptionPlace> {
    await application.get('PreferenceService').set('feature.interpretation.caption.width', width)
    const { view } = this
    const anchor = box ?? this.usualBox()
    if (view) {
      this.moveTo(view, anchor)
    } else {
      const { workArea } = screen.getDisplayMatching(anchor)
      this.keepBox(
        placeCaptionBox(anchor, { width: captionBoxWidth(workArea, width), height: anchor.height }, workArea)
      )
    }
    if (!box) this.keepBox(null)
    return this.tellPlace()
  }

  passClicks(senderId: string | null, pass: InputFor<'ai.interpretation.caption_window.pass_clicks'>): void {
    this.viewOf(senderId)?.window.setIgnoreMouseEvents(pass, { forward: true })
  }

  private follow(state: InterpretationSessionState): void {
    this.session = state
    if (!LISTENING_PHASES.includes(state.phase)) return
    try {
      this.show()
    } catch (error) {
      logger.error('Failed to show the caption window', error as Error)
      // The session is still announcing this state, so let it finish first.
      queueMicrotask(() => this.stopSession())
    }
  }

  private show(): BrowserWindow {
    this.view ??= this.open()
    const { window } = this.view
    if (!window.isVisible()) window.showInactive()
    return window
  }

  private open(): CaptionView {
    const wm = application.get('WindowManager')
    const id = wm.open(WindowType.InterpretationCaption)
    const window = wm.getWindow(id)
    if (!window) throw new Error(`Caption window ${id} is gone`)
    const anchor = this.chosenBox() ?? this.usualBox()
    const view: CaptionView = { id, window, anchor, box: anchor, layout: { height: anchor.height, stripHeight: 0 } }
    this.place(view)
    return view
  }

  private chosenBox(): Rectangle | null {
    return application.get('CacheService').getPersist('interpretation.caption_box') ?? null
  }

  private keepBox(box: Rectangle | null): void {
    application.get('CacheService').setPersist('interpretation.caption_box', box)
  }

  private chosenWidth(): number | null {
    return application.get('PreferenceService').get('feature.interpretation.caption.width')
  }

  private usualBox(): Rectangle {
    const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    return defaultCaptionBox(INITIAL_HEIGHT, workArea, this.chosenWidth())
  }

  private watch(id: string, window: BrowserWindow): void {
    const close = (reason: string) => {
      logger.warn('Closing a caption window that shows nothing', { reason })
      application.get('WindowManager').close(id)
    }
    window.on('hide', () => this.pauseSession())
    window.webContents.on('render-process-gone', (_event, { reason }) => close(reason))
    window.webContents.on('did-fail-load', (_event, _code, description, _url, isMainFrame) => {
      if (isMainFrame) close(description)
    })
  }

  /** Puts the window where its box belongs now: at its current size, inside the nearest display. */
  private place(view: CaptionView): CaptionWindowPlacement {
    const { layout, window } = view
    // While someone drags the captions, they belong where the pointer has them.
    const anchor = view.grip || view.pull ? view.box : view.anchor
    const { workArea } = screen.getDisplayMatching(anchor)
    const zoom = window.webContents.getZoomFactor()
    const width =
      layout.width === undefined
        ? captionBoxWidth(workArea, view.pull?.width ?? this.chosenWidth())
        : Math.ceil(layout.width * zoom)
    const stripSide = captionStripSide(anchor, workArea)
    view.box = placeCaptionBox(anchor, { width, height: Math.ceil(layout.height * zoom) }, workArea)
    // Beyond the work area the system may move the window, and the captions with it.
    const stripHeight = Math.min(Math.ceil(layout.stripHeight * zoom), captionStripRoom(view.box, stripSide, workArea))
    window.setBounds(captionWindowBounds(view.box, stripHeight, stripSide))
    return {
      stripSide,
      stripHeight: Math.floor(stripHeight / zoom),
      maxCaptionHeight: Math.floor(captionBoxMaxHeight(workArea) / zoom),
      widthPercent: Math.round((view.box.width / workArea.width) * 100)
    }
  }

  private moveTo(view: CaptionView, box: Rectangle): void {
    view.anchor = box
    const placement = this.place(view)
    view.anchor = view.box
    this.keepBox(view.box)
    this.announce(view, placement)
  }

  /** Keeps every open settings page at the place where the captions are now. */
  private tellPlace(): CaptionPlace {
    const place = this.getPlace()
    application.get('IpcApiService').broadcast('ai.interpretation.caption_window.place_changed', place)
    return place
  }

  private announce(view: CaptionView, placement: CaptionWindowPlacement): void {
    application.get('IpcApiService').send(view.id, 'ai.interpretation.caption_window.placed', placement)
  }

  private viewOf(senderId: string | null): CaptionView | undefined {
    return senderId !== null && this.view?.id === senderId ? this.view : undefined
  }

  private pauseSession(): void {
    const { session } = this
    if (session.phase === 'idle' || !LISTENING_PHASES.includes(session.phase)) return
    try {
      application.get('InterpretationSessionService').pause(session.sessionId)
    } catch {
      // It cannot be paused while it starts or changes direction.
      this.stopSession()
    }
  }

  private stopSession(): void {
    const { session } = this
    if (session.phase === 'idle') return
    application
      .get('InterpretationSessionService')
      .stop(session.sessionId)
      .catch((error: unknown) => logger.warn('Failed to stop the session without a window', error as Error))
  }
}
