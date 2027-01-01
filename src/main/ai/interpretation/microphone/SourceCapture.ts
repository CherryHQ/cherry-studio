import { randomUUID } from 'node:crypto'

import type { Disposable } from '@main/core/lifecycle'
import type {
  InterpretationCaptureEvent,
  InterpretationCaptureRequest,
  InterpretationCaptureStatus,
  InterpretationGap,
  InterpretationSoundSource
} from '@shared/ai/interpretation'
import type { SpeechPcmChunk } from '@shared/ai/voice'

import { AutomaticGain } from './AutomaticGain'
import { CaptureTimeline, undeliveredGap } from './CaptureTimeline'
import { computeRms } from './speechDetector'

const STALL_TIMEOUT_MS = 3_000
/** A timer that is this late means that the main process was blocked. */
const LATE_TIMER_MS = 500
const RETRY_WINDOW_MS = 3_000
const RETRY_INTERVAL_MS = 500
const LOST_RETRY_INTERVAL_MS = 3_000
const UNRESPONSIVE_TIMEOUT_MS = 15_000
/** How long the page may take to say how much it had captured. */
const CAPTURE_END_TIMEOUT_MS = 1_000

type ActiveCapture = InterpretationCaptureRequest & {
  /** Session time at which it was asked for. Nothing of it can be older. */
  readonly sinceMs: number
  /** The page already knows it. */
  requested?: boolean
  grant?: Disposable
}

export interface SourceCaptureHost {
  /** Session time in milliseconds. */
  elapsedMs(sessionId: string): number
  /** Lets the page open the source. Undefined while there is no page. Throws when it may not. */
  grant(source: InterpretationSoundSource): Disposable | undefined
  /** The wanted captures changed. */
  sendRequests(): void
  stateChanged(source: InterpretationSoundSource): void
  gap(source: InterpretationSoundSource, sessionId: string, gap: InterpretationGap): void
  /** The same chunk if the source did not hear the application's own voice, otherwise one with silence there. */
  withoutOwnVoice(source: InterpretationSoundSource, chunk: SpeechPcmChunk): SpeechPcmChunk
  /** The source is gone for now. Returns whether the session goes on with another one. */
  goesOnWithout(source: InterpretationSoundSource): boolean
  /** Nothing is left to listen to. */
  gaveUp(sessionId: string): void
}

/** One source of a session: opens it, opens it again when it is lost, and places its audio in session time. */
export class SourceCapture {
  private readonly timeline = new CaptureTimeline()
  private readonly gain = new AutomaticGain()
  private deviceId: string | null = null
  private sessionId?: string
  private active?: ActiveCapture
  /** A capture whose page has not yet said how much of it was never delivered. Without frames it is estimated. */
  private ended?: { readonly settle: (captureId?: string, capturedFrames?: number) => void }
  private currentStatus: InterpretationCaptureStatus = 'off'
  private currentDevice?: string
  private openedDevice?: string
  /** The device that the current gain was learned on. */
  private gainDeviceId?: string
  private retryDeadline?: number
  private stallTimer?: ReturnType<typeof setTimeout>
  private unresponsiveTimer?: ReturnType<typeof setTimeout>
  private retryTimer?: ReturnType<typeof setTimeout>

  constructor(
    readonly source: InterpretationSoundSource,
    private readonly host: SourceCaptureHost
  ) {}

  get status(): InterpretationCaptureStatus {
    return this.currentStatus
  }

  /** Name of the device in use, once it is on. */
  get device(): string | undefined {
    return this.currentDevice
  }

  get captureId(): string | undefined {
    return this.active?.captureId
  }

  /** What the page has to capture, without one that waits to be opened again. */
  get request(): InterpretationCaptureRequest | undefined {
    if (!this.active?.grant) return undefined
    const { captureId, source, deviceId } = this.active
    return { captureId, source, deviceId }
  }

  /** For a new session, whose time begins at zero. */
  reset(): void {
    this.timeline.reset()
    this.gain.reset()
    this.stop()
  }

  resetGain(): void {
    this.gain.reset()
  }

  select(deviceId: string | null): void {
    if (deviceId === this.deviceId) return
    this.deviceId = deviceId
    this.replace()
  }

  begin(sessionId: string): void {
    this.sessionId = sessionId
    this.retryDeadline = undefined
    this.timeline.beginListening(this.host.elapsedMs(sessionId))
    this.open()
  }

  /** The session listens no more. What is missing until now is reported, in part only once the page has answered. */
  end(): void {
    const { sessionId } = this
    if (sessionId) this.endTimeline(sessionId)
    this.stop()
  }

  /** The page says how much an ended capture had captured. Without arguments, nobody will. */
  settle(captureId?: string, capturedFrames?: number): void {
    this.ended?.settle(captureId, capturedFrames)
  }

  stop(): void {
    this.sessionId = undefined
    this.giveUp()
  }

  /** Closes the source, but the session still runs: what is missing from now on counts until `end`. */
  giveUp(): void {
    this.retryDeadline = undefined
    this.clearTimers()
    const active = this.active !== undefined
    this.release()
    if (active) this.host.sendRequests()
    this.setStatus('off')
  }

  /** The page can capture now. One that was loaded again lost its capture, whose frames would start over. */
  attach(): void {
    if (this.active?.requested) this.replace()
    if (this.active && this.acquireGrant(this.active)) this.active.requested = true
  }

  report(event: InterpretationCaptureEvent): void {
    switch (event.type) {
      case 'opened':
        this.clearUnresponsiveTimer()
        this.handleOpened(event.device, this.source === 'system' ? this.source : event.deviceId)
        this.armStallTimer()
        // A lost source is back only once it is heard.
        if (this.currentStatus !== 'lost') this.setStatus('on', event.device)
        return
      case 'default-changed':
        if (this.active?.deviceId === null) this.replace()
        return
      case 'closed':
        return
      case 'denied':
        this.handleUnavailable(true)
        return
      case 'unavailable':
        this.handleUnavailable(false, event.quietSince)
    }
  }

  /** Returns the audio in session time, its level before gain, and whether any of it was replaced with silence. */
  take(
    { startFrame, samples, capturedAt }: SpeechPcmChunk & { readonly capturedAt: number },
    autoGain: boolean
  ): { readonly chunk: SpeechPcmChunk; readonly level: number; readonly silenced: boolean } | undefined {
    const { sessionId, active } = this
    if (!sessionId || !active) return undefined
    this.clearUnresponsiveTimer()
    this.retryDeadline = undefined
    this.armStallTimer()
    if (this.currentStatus === 'lost') this.setStatus('on', this.openedDevice)

    const placed = this.timeline.placeChunk(
      startFrame,
      samples.length,
      this.sessionTimeAt(active, sessionId, capturedAt)
    )
    if (placed.gap) this.host.gap(this.source, sessionId, placed.gap)
    const captured = { startFrame: placed.startFrame, samples }
    const heard = this.host.withoutOwnVoice(this.source, captured)
    const silenced = heard !== captured
    return {
      // From a silence that is not in the room, gain would learn that its hum is speech.
      chunk: autoGain && !silenced ? { ...heard, samples: this.gain.process(heard.samples) } : heard,
      level: computeRms(heard.samples),
      silenced
    }
  }

  /** Opens it again at once, because something else has to be heard from now on. */
  private replace(): void {
    // Once it was given up, the session is about to pause.
    if (!this.sessionId || this.currentStatus === 'off') return
    this.timeline.markCaptureLost(this.host.elapsedMs(this.sessionId))
    this.retryDeadline = undefined
    this.open()
  }

  private open(): void {
    const { sessionId } = this
    if (!sessionId) return
    this.clearTimers()
    this.release()
    const capture: ActiveCapture = {
      captureId: randomUUID(),
      source: this.source,
      deviceId: this.deviceId,
      sinceMs: this.host.elapsedMs(sessionId)
    }
    this.active = capture
    const lost = this.currentStatus === 'lost'
    this.setStatus(lost ? 'lost' : 'opening')
    if (!this.acquireGrant(capture)) return
    if (capture.grant) {
      capture.requested = true
      this.host.sendRequests()
    }
    const timeoutMs =
      !lost && this.retryDeadline !== undefined ? Math.max(0, this.retryDeadline - Date.now()) : UNRESPONSIVE_TIMEOUT_MS
    this.unresponsiveTimer = setTimeout(() => {
      if (this.active === capture) this.handleUnavailable(true)
    }, timeoutMs)
  }

  private handleOpened(device: string, deviceId: string | undefined): void {
    // Names are not unique. Without an ID it could be any device.
    if (deviceId === undefined || deviceId !== this.gainDeviceId) this.gain.reset()
    this.gainDeviceId = deviceId
    this.openedDevice = device
  }

  private handleUnavailable(giveUpNow: boolean, quietSince?: number): void {
    const { sessionId, active } = this
    if (!sessionId) return
    const quietSinceMs =
      active && quietSince !== undefined ? this.sessionTimeAt(active, sessionId, quietSince) : undefined
    this.timeline.markCaptureLost(this.host.elapsedMs(sessionId), quietSinceMs)
    this.clearTimers()
    this.release()
    this.host.sendRequests()

    const now = Date.now()
    this.retryDeadline ??= now + RETRY_WINDOW_MS
    const lost = this.currentStatus === 'lost' || giveUpNow || now >= this.retryDeadline
    if (lost && !this.host.goesOnWithout(this.source)) {
      this.host.gaveUp(sessionId)
      return
    }
    this.setStatus(lost ? 'lost' : 'opening')
    const delayMs = lost ? LOST_RETRY_INTERVAL_MS : Math.min(RETRY_INTERVAL_MS, this.retryDeadline - now)
    this.retryTimer = setTimeout(() => this.open(), delayMs)
  }

  /** Call it before the capture is released, so that its page can still be asked. */
  private endTimeline(sessionId: string): void {
    const { gap, undelivered } = this.timeline.endListening(this.host.elapsedMs(sessionId))
    if (gap) this.host.gap(this.source, sessionId, gap)
    this.settle()
    const captureId = this.active?.captureId
    if (!undelivered || !captureId) return
    const settle = (id = captureId, capturedFrames?: number) => {
      if (id !== captureId || this.ended?.settle !== settle) return
      clearTimeout(timer)
      this.ended = undefined
      const lost = undeliveredGap(undelivered, capturedFrames)
      if (lost) this.host.gap(this.source, sessionId, lost)
    }
    const timer = setTimeout(settle, CAPTURE_END_TIMEOUT_MS)
    this.ended = { settle }
  }

  /** Session time of a moment that the page read from the computer's clock. That clock can be changed at any time. */
  private sessionTimeAt({ sinceMs }: ActiveCapture, sessionId: string, wallMs: number): number {
    return Math.max(sinceMs, this.host.elapsedMs(sessionId) - Math.max(0, Date.now() - wallMs))
  }

  /** False only when the page may not have it, which counts as unavailable. */
  private acquireGrant(capture: ActiveCapture): boolean {
    if (capture.grant) return true
    try {
      capture.grant = this.host.grant(this.source)
      return true
    } catch {
      queueMicrotask(() => {
        if (this.active === capture) this.handleUnavailable(true)
      })
      return false
    }
  }

  private release(): void {
    const previous = this.active
    this.active = undefined
    previous?.grant?.dispose()
  }

  private setStatus(next: InterpretationCaptureStatus, device?: string): void {
    if (next === this.currentStatus && device === this.currentDevice) return
    this.currentStatus = next
    this.currentDevice = device
    this.host.stateChanged(this.source)
  }

  private armStallTimer(): void {
    if (this.stallTimer !== undefined) clearTimeout(this.stallTimer)
    const dueAt = Date.now() + STALL_TIMEOUT_MS
    this.stallTimer = setTimeout(() => {
      this.stallTimer = undefined
      // When this process was blocked, audio may be waiting that it could not read yet.
      if (Date.now() - dueAt > LATE_TIMER_MS) this.armStallTimer()
      else this.handleUnavailable(false)
    }, STALL_TIMEOUT_MS)
  }

  private clearUnresponsiveTimer(): void {
    clearTimeout(this.unresponsiveTimer)
    this.unresponsiveTimer = undefined
  }

  private clearTimers(): void {
    clearTimeout(this.stallTimer)
    clearTimeout(this.retryTimer)
    this.stallTimer = undefined
    this.retryTimer = undefined
    this.clearUnresponsiveTimer()
  }
}
