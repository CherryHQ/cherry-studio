import { randomUUID } from 'node:crypto'

import type { WebContents } from 'electron'
import { systemPreferences } from 'electron'

import { application } from '@application'
import { loggerService } from '@logger'
import { getMicrophoneStatus, openMicrophoneSettings } from '@main/ai/voice/voicePlatform'
import { VoiceRuntimeError } from '@main/ai/voice/VoiceRuntimeError'
import {
  BaseService,
  DependsOn,
  type Disposable,
  Injectable,
  Phase,
  ServicePhase,
  toDisposable
} from '@main/core/lifecycle'
import { WindowType } from '@main/core/window/types'
import type {
  InterpretationCaptureRequest,
  InterpretationMicrophoneState,
  InterpretationPhase,
  InterpretationSessionState,
  MicrophonePermission
} from '@shared/ai/interpretation'
import type { SpeechPcmChunk } from '@shared/ai/voice'
import type { InputFor } from '@shared/ipc/types'

import { InterpretationRuntimeError } from '../InterpretationRuntimeError'
import { AutomaticGain } from './AutomaticGain'
import { CaptureTimeline, undeliveredGap } from './CaptureTimeline'
import { computeRms, listeningState, type SpeechDetector } from './speechDetector'

const logger = loggerService.withContext('InterpretationMicrophoneService')

const STALL_TIMEOUT_MS = 3_000
/** A timer that is this late means that the main process was blocked. */
const LATE_TIMER_MS = 500
const RETRY_WINDOW_MS = 3_000
const RETRY_INTERVAL_MS = 500
const UNRESPONSIVE_TIMEOUT_MS = 15_000
/** How long the page may take to say how much it had captured. */
const CAPTURE_END_TIMEOUT_MS = 1_000
const LISTENING_PHASES: readonly InterpretationPhase[] = ['running', 'reconnecting', 'switching']
const DEVICE_PREFERENCE_KEY = 'feature.interpretation.microphone.device_id'
const AUTO_GAIN_PREFERENCE_KEY = 'feature.interpretation.microphone.auto_gain'

type ActiveCapture = {
  readonly captureId: string
  readonly sessionId: string
  readonly deviceId: string | null
  /** Session time at which it was asked for. Nothing of it can be older. */
  readonly sinceMs: number
  /** The page already knows it. */
  requested?: boolean
  grant?: Disposable
}

/**
 * Coordinates microphone capture for live interpretation: permission, device selection,
 * timeline alignment, automatic gain, pre-gain level, retries, and the connection for a speech detector.
 */
@Injectable('InterpretationMicrophoneService')
@ServicePhase(Phase.WhenReady)
@DependsOn([
  'InterpretationSessionService',
  'InterpretationCaptionWindowService',
  'VoiceSessionService',
  'WindowManager'
])
export class InterpretationMicrophoneService extends BaseService {
  private readonly timeline = new CaptureTimeline()
  private readonly gain = new AutomaticGain()
  private detector?: SpeechDetector
  private sessionState: InterpretationSessionState = { phase: 'idle' }
  private permission: MicrophonePermission = 'unknown'
  private captureStatus: InterpretationMicrophoneState['capture'] = 'off'
  private device?: string
  /** The microphone that the current gain was learned on. */
  private gainDeviceId?: string
  private selectedDeviceId: string | null = null
  private autoGainEnabled = true
  private attachedWindowId?: string
  /** The latest session whose engine uses the microphone. No other session may open it. */
  private microphoneSessionId?: string
  private listeningSessionId?: string
  private activeCapture?: ActiveCapture
  private pendingUnavailableSessionId?: string
  /** A capture whose page has not yet said how much of it was never delivered. Without frames it is estimated. */
  private endedCapture?: { readonly settle: (captureId?: string, capturedFrames?: number) => void }
  private retryDeadline?: number
  private stallTimer?: ReturnType<typeof setTimeout>
  private unresponsiveTimer?: ReturnType<typeof setTimeout>
  private retryTimer?: ReturnType<typeof setTimeout>

  protected override onInit(): void {
    const preferences = application.get('PreferenceService')
    this.selectedDeviceId = preferences.get(DEVICE_PREFERENCE_KEY)
    this.autoGainEnabled = preferences.get(AUTO_GAIN_PREFERENCE_KEY)
    this.permission = getMicrophoneStatus()

    const sessions = application.get('InterpretationSessionService')
    this.registerDisposable(sessions.registerAudioSource((sessionId, signal) => this.prepareAudio(sessionId, signal)))
    this.registerDisposable(sessions.onStateChanged((state) => this.followSession(state)))
    this.registerDisposable(
      application
        .get('WindowManager')
        .onWindowDestroyedByType(WindowType.InterpretationCaption, ({ id }) => this.handleWindowDestroyed(id))
    )
    this.registerDisposable(
      preferences.subscribeChange(DEVICE_PREFERENCE_KEY, (deviceId) => this.handleDevicePreferenceChange(deviceId))
    )
    this.registerDisposable(
      preferences.subscribeChange(AUTO_GAIN_PREFERENCE_KEY, (enabled) => this.handleAutoGainPreferenceChange(enabled))
    )
  }

  protected override onStop(): void {
    this.endedCapture?.settle()
    this.listeningSessionId = undefined
    this.pendingUnavailableSessionId = undefined
    this.retryDeadline = undefined
    this.stopCapture(false)
  }

  getState(): InterpretationMicrophoneState {
    const current = getMicrophoneStatus()
    if (current !== 'unknown' && current !== this.permission) {
      this.permission = current
      this.broadcastState()
    }
    return this.buildState()
  }

  async openSettings(): Promise<void> {
    try {
      await openMicrophoneSettings()
    } catch (error) {
      if (error instanceof VoiceRuntimeError && error.reason === 'unsupported') {
        throw new InterpretationRuntimeError('unsupported')
      }
      throw error
    }
  }

  /** Without a detector, no listening state is reported. A new one replaces the one before it. */
  connectSpeechDetector(detector: SpeechDetector): Disposable {
    this.detector = detector
    return toDisposable(() => {
      if (this.detector === detector) this.detector = undefined
    })
  }

  attach(senderId: string | null): InterpretationCaptureRequest | null {
    const window = this.captionWindow(senderId)
    if (!senderId || !window) return null
    this.attachedWindowId = senderId
    if (this.activeCapture?.requested) {
      // The page was loaded again and lost its microphone. Its frames would start over under the same ID.
      const { sessionId } = this.activeCapture
      this.timeline.markCaptureLost(this.elapsedOf(sessionId))
      this.openCapture(sessionId)
    }
    const capture = this.activeCapture
    if (!capture || (!capture.grant && !this.acquireGrant(capture, window.webContents))) return null
    capture.requested = true
    return { captureId: capture.captureId, deviceId: capture.deviceId }
  }

  report(senderId: string | null, input: InputFor<'ai.interpretation.capture.report'>): void {
    if (input.event.type === 'closed') {
      if (senderId === this.attachedWindowId) this.endedCapture?.settle(input.captureId, input.event.frames)
      return
    }
    const capture = this.activeCapture
    if (!capture || !this.isActiveCaptureSender(senderId, input.captureId)) return
    const { event } = input
    switch (event.type) {
      case 'opened':
        this.clearUnresponsiveTimer()
        // Names are not unique. Without an ID it could be any device.
        if (event.deviceId === undefined || event.deviceId !== this.gainDeviceId) this.gain.reset()
        this.gainDeviceId = event.deviceId
        this.device = event.device
        this.setCaptureState('on')
        this.armStallTimer(capture.sessionId)
        return
      case 'default-changed':
        if (capture.deviceId !== null) return
        this.timeline.markCaptureLost(this.elapsedOf(capture.sessionId))
        this.retryDeadline = undefined
        this.openCapture(capture.sessionId)
        return
      case 'denied':
        this.permission = 'denied'
        this.broadcastState()
        this.stopCapture(true)
        application.get('InterpretationSessionService').failSession(capture.sessionId, 'microphone_permission')
        return
      case 'unavailable':
        this.handleCaptureUnavailable(
          capture.sessionId,
          false,
          event.quietSince === undefined ? undefined : this.sessionTimeAt(capture, event.quietSince)
        )
    }
  }

  write(senderId: string | null, input: InputFor<'ai.interpretation.capture.write'>): boolean {
    const capture = this.activeCapture
    if (!capture || !this.isActiveCaptureSender(senderId, input.captureId)) return false
    if (
      this.sessionState.phase === 'idle' ||
      !LISTENING_PHASES.includes(this.sessionState.phase) ||
      this.sessionState.sessionId !== capture.sessionId
    ) {
      return false
    }

    this.clearUnresponsiveTimer()
    this.retryDeadline = undefined
    this.armStallTimer(capture.sessionId)

    const level = computeRms(input.samples)
    application.get('IpcApiService').broadcast('ai.interpretation.microphone.level', Math.min(1, level * 4))

    const sessions = application.get('InterpretationSessionService')
    const capturedMs = this.sessionTimeAt(capture, input.capturedAt)
    const placed = this.timeline.placeChunk(input.startFrame, input.samples.length, capturedMs)
    if (placed.gap) sessions.reportGap(capture.sessionId, placed.gap)

    const samples = this.autoGainEnabled ? this.gain.process(input.samples) : input.samples
    const chunk = { startFrame: placed.startFrame, samples }
    sessions.writeAudio(capture.sessionId, chunk)
    this.detectSpeech(capture.sessionId, chunk, level)
    return this.activeCapture?.captureId === input.captureId
  }

  private detectSpeech(sessionId: string, chunk: SpeechPcmChunk, level: number): void {
    if (!this.detector) return
    const sessions = application.get('InterpretationSessionService')
    try {
      this.detector.push(chunk)
      sessions.reportListening(sessionId, listeningState(this.detector.reading.speaking, level))
    } catch (error) {
      // Captions do not need it, and an error here would end the capture again and again.
      logger.error('Speech detection failed and is off', error as Error)
      this.detector = undefined
      // Otherwise the window could go on saying that nobody speaks.
      if (sessions.getSnapshot().listening) sessions.reportListening(sessionId, 'speech')
    }
  }

  private async prepareAudio(sessionId: string, signal: AbortSignal): Promise<void> {
    this.microphoneSessionId = sessionId
    let status = getMicrophoneStatus()
    this.updatePermission(status)
    if (status === 'denied' || status === 'restricted') {
      throw new InterpretationRuntimeError('microphone_permission')
    }
    if (status === 'not-determined' && process.platform === 'darwin') {
      let granted = false
      try {
        granted = await systemPreferences.askForMediaAccess('microphone')
      } catch {
        granted = false
      }
      if (signal.aborted) return
      status = getMicrophoneStatus()
      if (!granted) {
        this.updatePermission(status === 'unknown' ? 'denied' : status)
        throw new InterpretationRuntimeError('microphone_permission')
      }
      this.updatePermission(status === 'unknown' ? 'granted' : status)
    }
  }

  private followSession(state: InterpretationSessionState): void {
    this.sessionState = state
    if (state.phase === 'starting') {
      this.timeline.reset()
      this.gain.reset()
      this.listeningSessionId = undefined
      this.pendingUnavailableSessionId = undefined
      this.retryDeadline = undefined
      this.stopCapture(true)
      return
    }

    if (state.phase !== 'idle' && this.takesAudio(state)) {
      if (this.pendingUnavailableSessionId === state.sessionId && state.phase !== 'switching') {
        this.pendingUnavailableSessionId = undefined
        application.get('InterpretationSessionService').pause(state.sessionId, 'microphone-unavailable')
        return
      }
      if (this.listeningSessionId !== state.sessionId) {
        this.listeningSessionId = state.sessionId
        this.pendingUnavailableSessionId = undefined
        this.retryDeadline = undefined
        this.timeline.beginListening(this.elapsedOf(state.sessionId))
        this.openCapture(state.sessionId)
      }
      return
    }

    const endedSessionId = this.listeningSessionId
    this.listeningSessionId = undefined
    this.pendingUnavailableSessionId = undefined
    this.retryDeadline = undefined
    if (endedSessionId) this.endListening(endedSessionId)
    this.stopCapture(true)
  }

  /** The phase alone does not tell: a paused session also goes through `switching`. */
  private takesAudio(state: Exclude<InterpretationSessionState, { phase: 'idle' }>): boolean {
    if (state.sessionId !== this.microphoneSessionId) return false
    const clock = application.get('InterpretationSessionService').getClock(state.sessionId)
    return LISTENING_PHASES.includes(state.phase) && clock?.running === true
  }

  private openCapture(sessionId: string): void {
    if (this.listeningSessionId !== sessionId) return
    this.clearTimers()
    this.releaseActiveCapture(false)

    const capture: ActiveCapture = {
      captureId: randomUUID(),
      sessionId,
      deviceId: this.selectedDeviceId,
      sinceMs: this.elapsedOf(sessionId)
    }
    this.activeCapture = capture
    this.device = undefined
    this.setCaptureState('opening')

    const window = this.captionWindow(this.attachedWindowId)
    if (window && this.attachedWindowId) {
      if (!this.acquireGrant(capture, window.webContents)) return
      capture.requested = true
      application.get('IpcApiService').send(this.attachedWindowId, 'ai.interpretation.capture.requested', {
        captureId: capture.captureId,
        deviceId: capture.deviceId
      })
    }

    const timeoutMs =
      this.retryDeadline !== undefined ? Math.max(0, this.retryDeadline - Date.now()) : UNRESPONSIVE_TIMEOUT_MS
    this.unresponsiveTimer = setTimeout(() => {
      if (this.activeCapture?.captureId === capture.captureId) {
        this.handleCaptureUnavailable(sessionId, true)
      }
    }, timeoutMs)
  }

  private handleCaptureUnavailable(sessionId: string, giveUpNow: boolean, quietSinceMs?: number): void {
    if (this.listeningSessionId !== sessionId) return
    const elapsed = this.elapsedOf(sessionId)
    this.timeline.markCaptureLost(elapsed, quietSinceMs)
    this.clearTimers()
    this.releaseActiveCapture(true)
    this.device = undefined

    const now = Date.now()
    this.retryDeadline ??= now + RETRY_WINDOW_MS
    if (giveUpNow || now >= this.retryDeadline) {
      this.retryDeadline = undefined
      this.setCaptureState('off')
      if (this.sessionState.phase === 'switching') {
        // The clock runs on until the change is done, and all of that time is missing.
        this.pendingUnavailableSessionId = sessionId
        return
      }
      this.listeningSessionId = undefined
      this.endListening(sessionId)
      const sessions = application.get('InterpretationSessionService')
      if (this.sessionState.phase === 'running' || this.sessionState.phase === 'reconnecting') {
        sessions.pause(sessionId, 'microphone-unavailable')
      }
      return
    }

    this.setCaptureState('opening')
    const delayMs = Math.min(RETRY_INTERVAL_MS, Math.max(0, this.retryDeadline - now))
    this.retryTimer = setTimeout(() => this.openCapture(sessionId), delayMs)
  }

  /** Call it before the capture is released, so that its page can still be asked. */
  private endListening(sessionId: string): void {
    const { gap, undelivered } = this.timeline.endListening(this.elapsedOf(sessionId))
    const sessions = application.get('InterpretationSessionService')
    if (gap) sessions.reportGap(sessionId, gap)
    this.endedCapture?.settle()
    const captureId = this.activeCapture?.captureId
    if (!undelivered || !captureId) return
    const settle = (id = captureId, capturedFrames?: number) => {
      if (id !== captureId || this.endedCapture?.settle !== settle) return
      clearTimeout(timer)
      this.endedCapture = undefined
      const lost = undeliveredGap(undelivered, capturedFrames)
      if (lost) sessions.reportGap(sessionId, lost)
    }
    const timer = setTimeout(settle, CAPTURE_END_TIMEOUT_MS)
    this.endedCapture = { settle }
  }

  private stopCapture(notifyRenderer: boolean): void {
    this.clearTimers()
    this.releaseActiveCapture(notifyRenderer)
    this.device = undefined
    this.setCaptureState('off')
  }

  private releaseActiveCapture(notifyRenderer: boolean): void {
    const previous = this.activeCapture
    this.activeCapture = undefined
    previous?.grant?.dispose()
    if (notifyRenderer && this.attachedWindowId && this.captionWindow(this.attachedWindowId)) {
      application.get('IpcApiService').send(this.attachedWindowId, 'ai.interpretation.capture.requested', null)
    }
  }

  private acquireGrant(capture: ActiveCapture, webContents: WebContents): boolean {
    try {
      capture.grant = application.get('VoiceSessionService').grantReservedMicrophone(webContents)
      return true
    } catch (error) {
      logger.warn('Failed to grant microphone to caption window', error as Error)
      queueMicrotask(() => {
        if (this.activeCapture?.captureId === capture.captureId) {
          this.handleCaptureUnavailable(capture.sessionId, true)
        }
      })
      return false
    }
  }

  private handleDevicePreferenceChange(deviceId: string | null): void {
    if (deviceId === this.selectedDeviceId) return
    this.selectedDeviceId = deviceId
    if (!this.listeningSessionId || this.pendingUnavailableSessionId) return
    this.timeline.markCaptureLost(this.elapsedOf(this.listeningSessionId))
    this.retryDeadline = undefined
    this.openCapture(this.listeningSessionId)
  }

  private handleAutoGainPreferenceChange(enabled: boolean): void {
    if (enabled === this.autoGainEnabled) return
    this.autoGainEnabled = enabled
    if (enabled) this.gain.reset()
  }

  private handleWindowDestroyed(windowId: string): void {
    if (this.attachedWindowId !== windowId) return
    this.attachedWindowId = undefined
    if (this.listeningSessionId) this.endListening(this.listeningSessionId)
    this.endedCapture?.settle()
    this.listeningSessionId = undefined
    this.pendingUnavailableSessionId = undefined
    this.retryDeadline = undefined
    this.stopCapture(false)
  }

  private armStallTimer(sessionId: string): void {
    if (this.stallTimer !== undefined) clearTimeout(this.stallTimer)
    const dueAt = Date.now() + STALL_TIMEOUT_MS
    this.stallTimer = setTimeout(() => {
      this.stallTimer = undefined
      if (Date.now() - dueAt > LATE_TIMER_MS) {
        // This process was blocked, so audio may be waiting that it could not read yet.
        this.armStallTimer(sessionId)
      } else if (this.listeningSessionId === sessionId) {
        this.handleCaptureUnavailable(sessionId, false)
      }
    }, STALL_TIMEOUT_MS)
  }

  private clearUnresponsiveTimer(): void {
    if (this.unresponsiveTimer !== undefined) {
      clearTimeout(this.unresponsiveTimer)
      this.unresponsiveTimer = undefined
    }
  }

  private clearTimers(): void {
    if (this.stallTimer !== undefined) {
      clearTimeout(this.stallTimer)
      this.stallTimer = undefined
    }
    this.clearUnresponsiveTimer()
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    }
  }

  private isActiveCaptureSender(senderId: string | null, captureId: string): boolean {
    return (
      senderId !== null &&
      this.attachedWindowId === senderId &&
      Boolean(this.captionWindow(senderId)) &&
      this.activeCapture?.captureId === captureId
    )
  }

  private captionWindow(senderId: string | null | undefined) {
    if (!senderId) return undefined
    const wm = application.get('WindowManager')
    if (wm.getWindowType(senderId) !== WindowType.InterpretationCaption) return undefined
    const window = wm.getWindow(senderId)
    return window && !window.isDestroyed() ? window : undefined
  }

  /** Session time of a moment that the page read from the computer's clock. That clock can be changed at any time. */
  private sessionTimeAt({ sessionId, sinceMs }: ActiveCapture, wallMs: number): number {
    return Math.max(sinceMs, this.elapsedOf(sessionId) - Math.max(0, Date.now() - wallMs))
  }

  private elapsedOf(sessionId: string): number {
    return application.get('InterpretationSessionService').getClock(sessionId)?.elapsedMs ?? 0
  }

  private updatePermission(next: MicrophonePermission): void {
    if (next === this.permission) return
    this.permission = next
    this.broadcastState()
  }

  private setCaptureState(next: InterpretationMicrophoneState['capture']): void {
    if (next === this.captureStatus && (next === 'on' || this.device === undefined)) return
    this.captureStatus = next
    this.broadcastState()
  }

  private buildState(): InterpretationMicrophoneState {
    return {
      permission: this.permission,
      capture: this.captureStatus,
      ...(this.captureStatus === 'on' && this.device !== undefined && { device: this.device })
    }
  }

  private broadcastState(): void {
    application.get('IpcApiService').broadcast('ai.interpretation.microphone.state_changed', this.buildState())
  }
}
