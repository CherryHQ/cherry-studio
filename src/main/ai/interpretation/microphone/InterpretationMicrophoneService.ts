import { randomUUID } from 'node:crypto'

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
  InterpretationGap,
  InterpretationMicrophoneState,
  InterpretationPauseReason,
  InterpretationPhase,
  InterpretationSessionState,
  InterpretationSoundSource,
  InterpretationSystemSoundState,
  MicrophonePermission
} from '@shared/ai/interpretation'
import type { SpeechPcmChunk } from '@shared/ai/voice'
import type { InputFor } from '@shared/ipc/types'

import { InterpretationRuntimeError } from '../InterpretationRuntimeError'
import { CutOffSpeech } from './CutOffSpeech'
import type { ListeningSource, OwnVoice } from './ownVoice'
import { SourceCapture, type SourceCaptureHost } from './SourceCapture'
import { SourceMixer } from './SourceMixer'
import { listeningState, meterLevel, NOISE_LEVEL, type SpeechDetector } from './speechDetector'
import { asksForSystemSound, isSystemSoundSupported, openSystemSoundSettings } from './systemSound'

const logger = loggerService.withContext('InterpretationMicrophoneService')

const FRAMES_PER_MS = 16
/** The system's own question ends after a minute. */
const CHECK_TIMEOUT_MS = 75_000
const LISTENING_PHASES: readonly InterpretationPhase[] = ['running', 'reconnecting', 'switching']
const SOURCE_PREFERENCE_KEY = 'feature.interpretation.audio_source'
const DEVICE_PREFERENCE_KEY = 'feature.interpretation.microphone.device_id'
const AUTO_GAIN_PREFERENCE_KEY = 'feature.interpretation.microphone.auto_gain'
const UNAVAILABLE_REASONS = {
  microphone: 'microphone-unavailable',
  system: 'system-sound-unavailable'
} as const satisfies Record<InterpretationSoundSource, InterpretationPauseReason>
const LEVEL_EVENTS = {
  microphone: 'ai.interpretation.microphone.level',
  system: 'ai.interpretation.system_sound.level'
} as const satisfies Record<InterpretationSoundSource, string>

type SystemSoundCheck = {
  readonly checkId: string
  /** Absent until the caption window can answer. */
  windowId?: string
  grant?: Disposable
  readonly timer: ReturnType<typeof setTimeout>
  readonly finish: (allowed: boolean | undefined) => void
}

/**
 * Brings sound into a live interpretation session: the microphone, what the computer plays, or both as one stream.
 * Coordinates permissions, the captures of each source, the mix, and the connection for a speech detector.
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
  private readonly host: SourceCaptureHost = {
    elapsedMs: (sessionId) => this.elapsedOf(sessionId),
    grant: (source) => this.grant(source),
    sendRequests: () => this.sendRequests(),
    stateChanged: (source) => this.handleCaptureChanged(source),
    gap: (source, sessionId, gap) => this.reportGap(source, sessionId, gap),
    // System sound either leaves the voice out by itself, or nothing is read.
    withoutOwnVoice: (source, chunk) => (source === 'microphone' ? (this.ownVoice?.silence(chunk) ?? chunk) : chunk),
    goesOnWithout: (source) => this.goesOnWithout(source),
    gaveUp: (sessionId) => this.handleNothingLeft(sessionId)
  }
  private readonly captures: Record<InterpretationSoundSource, SourceCapture> = {
    microphone: new SourceCapture('microphone', this.host),
    system: new SourceCapture('system', this.host)
  }
  private readonly mixer = new SourceMixer()
  private readonly levels = new Map<InterpretationSoundSource, number>()
  private readonly cutOffSpeech = new CutOffSpeech()
  private detector?: SpeechDetector
  private ownVoice?: OwnVoice
  private sessionState: InterpretationSessionState = { phase: 'idle' }
  private permission: MicrophonePermission = 'unknown'
  private systemSoundPermission: InterpretationSystemSoundState['permission'] = 'unknown'
  private ownSound: InterpretationSystemSoundState['ownSound'] = 'unknown'
  private check?: SystemSoundCheck
  private autoGainEnabled = true
  private attachedWindowId?: string
  /** The latest session whose engine uses sound. No other session may open a source. */
  private audioSessionId?: string
  /** What that session listens to. */
  private sources: readonly InterpretationSoundSource[] = ['microphone']
  private listeningSessionId?: string
  private pendingUnavailableSessionId?: string

  protected override onInit(): void {
    const preferences = application.get('PreferenceService')
    this.captures.microphone.select(preferences.get(DEVICE_PREFERENCE_KEY))
    this.autoGainEnabled = preferences.get(AUTO_GAIN_PREFERENCE_KEY)
    this.permission = getMicrophoneStatus()
    if (isSystemSoundSupported() && !asksForSystemSound()) this.systemSoundPermission = 'granted'

    const sessions = application.get('InterpretationSessionService')
    this.registerDisposable(sessions.registerAudioSource((sessionId, signal) => this.prepareAudio(sessionId, signal)))
    this.registerDisposable(sessions.onStateChanged((state) => this.followSession(state)))
    this.registerDisposable(
      application
        .get('WindowManager')
        .onWindowDestroyedByType(WindowType.InterpretationCaption, ({ id }) => this.handleWindowDestroyed(id))
    )
    this.registerDisposable(
      preferences.subscribeChange(DEVICE_PREFERENCE_KEY, (deviceId) => this.captures.microphone.select(deviceId))
    )
    this.registerDisposable(
      preferences.subscribeChange(AUTO_GAIN_PREFERENCE_KEY, (enabled) => this.handleAutoGainPreferenceChange(enabled))
    )
  }

  protected override onStop(): void {
    this.check?.finish(undefined)
    this.stopListening()
    for (const capture of Object.values(this.captures)) capture.settle()
  }

  getState(): InterpretationMicrophoneState {
    const current = getMicrophoneStatus()
    if (current !== 'unknown') this.updatePermission(current)
    return this.buildState()
  }

  getSystemSoundState(): InterpretationSystemSoundState {
    return {
      supported: isSystemSoundSupported(),
      permission: this.systemSoundPermission,
      capture: this.captures.system.status,
      ownSound: this.ownSound
    }
  }

  openSettings(): Promise<void> {
    return this.openSystemPage(openMicrophoneSettings)
  }

  openSystemSoundSettings(): Promise<void> {
    return this.openSystemPage(openSystemSoundSettings)
  }

  /** Without a detector, no listening state is reported. A new one replaces the one before it. */
  connectSpeechDetector(detector: SpeechDetector): Disposable {
    this.detector = detector
    return toDisposable(() => {
      if (this.detector === detector) this.detector = undefined
    })
  }

  /** What the session hears, as long as its engine uses any of it. */
  getSources(sessionId: string): ListeningSource[] {
    if (sessionId !== this.audioSessionId) return []
    return this.sources.map((source) =>
      source === 'microphone'
        ? { kind: 'microphone' }
        : { kind: 'system-sound', ownSoundLeftOut: this.ownSound === 'excluded' }
    )
  }

  /** Lets whoever reads translations aloud keep them out of the microphone. */
  connectOwnVoice(ownVoice: OwnVoice): Disposable {
    this.ownVoice = ownVoice
    return toDisposable(() => {
      if (this.ownVoice === ownVoice) this.ownVoice = undefined
    })
  }

  /** Lets a window open system sound for a moment, outside a session. */
  async beginSystemSoundCheck(senderId: string | null): Promise<{ checkId: string }> {
    if (!isSystemSoundSupported()) throw new InterpretationRuntimeError('system_sound_unsupported')
    const window = senderId ? application.get('WindowManager').getWindow(senderId) : undefined
    if (!senderId || !window || window.isDestroyed()) throw new InterpretationRuntimeError('invalid_request')
    if (this.check) throw new InterpretationRuntimeError('busy')
    const voice = application.get('VoiceSessionService')
    let reservation: Disposable
    try {
      reservation = await voice.reserveAudio()
    } catch (error) {
      throw new InterpretationRuntimeError(
        error instanceof VoiceRuntimeError && error.reason === 'busy' ? 'busy' : 'service_stopped'
      )
    }
    const check = this.openCheck(() => reservation.dispose())
    try {
      check.grant = voice.grantReservedSystemSound(window.webContents)
    } catch {
      check.finish(undefined)
      throw new InterpretationRuntimeError('service_stopped')
    }
    check.windowId = senderId
    return { checkId: check.checkId }
  }

  finishSystemSoundCheck(
    senderId: string | null,
    { checkId, allowed, ownSoundExcluded }: InputFor<'ai.interpretation.system_sound.finish_check'>
  ): InterpretationSystemSoundState {
    if (this.check?.checkId === checkId && senderId !== null && this.check.windowId === senderId) {
      if (allowed) this.updateSystemSoundPermission('granted')
      else this.updateSystemSoundPermission(asksForSystemSound() ? 'denied' : 'unknown')
      if (allowed) this.updateOwnSound(ownSoundExcluded)
      this.check.finish(allowed)
    }
    return this.getSystemSoundState()
  }

  attach(senderId: string | null): readonly InterpretationCaptureRequest[] {
    if (!senderId || !this.captionWindow(senderId)) return []
    this.attachedWindowId = senderId
    this.sendCheck()
    for (const source of this.sources) this.captures[source].attach()
    return this.requests()
  }

  report(senderId: string | null, { captureId, event }: InputFor<'ai.interpretation.capture.report'>): void {
    if (event.type === 'closed') {
      if (senderId !== this.attachedWindowId) return
      for (const capture of Object.values(this.captures)) capture.settle(captureId, event.frames)
      return
    }
    const capture = this.findCapture(senderId, captureId)
    if (!capture) return
    if (capture.source === 'system' && !asksForSystemSound()) {
      // Nobody can refuse it here, so what looks like a refusal is a source that could not be opened.
      if (event.type === 'opened') this.updateSystemSoundPermission('granted')
      if (event.type === 'denied') {
        this.updateSystemSoundPermission('unknown')
        capture.report({ type: 'unavailable' })
        return
      }
    }
    if (event.type === 'denied') {
      if (capture.source === 'microphone') this.updatePermission('denied')
      else this.updateSystemSoundPermission('denied')
      const sessionId = this.listeningSessionId
      if (sessionId && !this.goesOnWithout(capture.source)) {
        for (const source of this.sources) this.captures[source].giveUp()
        application
          .get('InterpretationSessionService')
          .failSession(sessionId, capture.source === 'microphone' ? 'microphone_permission' : 'system_sound_permission')
        return
      }
    }
    if (event.type === 'opened' && capture.source === 'system') this.updateOwnSound(event.ownSoundExcluded === true)
    capture.report(event)
  }

  write(
    senderId: string | null,
    { captureId, startFrame, capturedAt, samples }: InputFor<'ai.interpretation.capture.write'>
  ): boolean {
    const capture = this.findCapture(senderId, captureId)
    const { sessionState } = this
    if (!capture || sessionState.phase === 'idle' || !LISTENING_PHASES.includes(sessionState.phase)) return false
    const { sessionId } = sessionState
    if (this.listeningSessionId !== sessionId) return false

    const taken = capture.take({ startFrame, capturedAt, samples }, this.autoGainEnabled)
    if (!taken) return false
    const { source } = capture
    // Silence that was put there says nothing about the microphone, which would otherwise count as dead.
    if (taken.silenced) this.levels.delete(source)
    else this.levels.set(source, taken.level)
    application.get('IpcApiService').broadcast(LEVEL_EVENTS[source], meterLevel(taken.level))

    if (this.sources.length === 1) {
      this.deliver(sessionId, taken.chunk)
    } else {
      if (taken.silenced) this.cutOffSpeech.silenced(taken.chunk)
      else if (source === 'microphone') this.reportCutOffSpeech(sessionId)
      else if (taken.level >= NOISE_LEVEL) this.cutOffSpeech.computerPlayed(taken.chunk)
      const { chunk, late } = this.mixer.push(source, taken.chunk)
      if (late) this.reportLost(source, sessionId, late)
      if (chunk) {
        this.deliver(sessionId, chunk)
        if (this.levels.has('microphone')) {
          this.cutOffSpeech.heard(chunk, this.detector?.reading.speaking ?? false)
        }
      }
    }
    return capture.captureId === captureId
  }

  private deliver(sessionId: string, chunk: SpeechPcmChunk): void {
    application.get('InterpretationSessionService').writeAudio(sessionId, chunk)
    this.detectSpeech(sessionId, chunk)
    const untilMs = (chunk.startFrame + chunk.samples.length) / FRAMES_PER_MS
    this.ownVoice?.heard(untilMs, this.detector?.reading.speaking ?? false)
  }

  private detectSpeech(sessionId: string, chunk: SpeechPcmChunk): void {
    if (!this.detector) return
    const sessions = application.get('InterpretationSessionService')
    try {
      this.detector.push(chunk)
      // Nothing was heard but silence that was put there.
      if (this.levels.size === 0) return
      const listening = listeningState(this.detector.reading.speaking, Math.max(...this.levels.values()))
      // A computer that plays nothing is silent down to the last bit, which says nothing about a fault.
      const expected = listening === 'no-signal' && !this.levels.has('microphone') ? 'silence' : listening
      sessions.reportListening(sessionId, expected)
    } catch (error) {
      // Captions do not need it, and an error here would end the capture again and again.
      logger.error('Speech detection failed and is off', error as Error)
      this.detector = undefined
      // Otherwise the window could go on saying that nobody speaks.
      if (sessions.getSnapshot().listening) sessions.reportListening(sessionId, 'speech')
    }
  }

  private async prepareAudio(sessionId: string, signal: AbortSignal): Promise<void> {
    this.audioSessionId = sessionId
    const choice = application.get('PreferenceService').get(SOURCE_PREFERENCE_KEY)
    this.sources = choice === 'both' ? ['microphone', 'system'] : [choice]
    if (this.sources.includes('system') && !isSystemSoundSupported()) {
      throw new InterpretationRuntimeError('system_sound_unsupported')
    }
    if (this.sources.includes('microphone')) await this.askForMicrophone(signal)
    if (signal.aborted) return
    if (this.sources.includes('system') && (this.systemSoundPermission !== 'granted' || this.ownSound === 'unknown')) {
      await this.checkSystemSound(signal)
    }
  }

  /** Makes macOS ask if it has not yet. Throws without permission. */
  async askForMicrophone(signal?: AbortSignal): Promise<void> {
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
      if (signal?.aborted) return
      status = getMicrophoneStatus()
      if (!granted) {
        this.updatePermission(status === 'unknown' ? 'denied' : status)
        throw new InterpretationRuntimeError('microphone_permission')
      }
      this.updatePermission(status === 'unknown' ? 'granted' : status)
    }
  }

  /**
   * The caption window opens system sound for a moment. macOS then never asks while the session clock runs, and it is
   * known from the start whether this application's own sound is left out.
   */
  private async checkSystemSound(signal: AbortSignal): Promise<void> {
    const allowed = await new Promise<boolean | undefined>((resolve) => {
      const check = this.openCheck(resolve)
      if (signal.aborted) check.finish(undefined)
      signal.addEventListener('abort', () => check.finish(undefined), { once: true })
      this.sendCheck()
    })
    // Elsewhere nobody can refuse it, and the session finds out by itself that nothing can be heard.
    if (!allowed && !signal.aborted && asksForSystemSound())
      throw new InterpretationRuntimeError('system_sound_permission')
  }

  private openCheck(finished: (allowed: boolean | undefined) => void): SystemSoundCheck {
    const check: SystemSoundCheck = {
      checkId: randomUUID(),
      timer: setTimeout(() => check.finish(undefined), CHECK_TIMEOUT_MS),
      finish: (allowed) => {
        if (this.check !== check) return
        this.check = undefined
        clearTimeout(check.timer)
        check.grant?.dispose()
        finished(allowed)
      }
    }
    this.check = check
    return check
  }

  /** Gives the check of a starting session to the caption window, as soon as there is one. */
  private sendCheck(): void {
    const { check, attachedWindowId } = this
    const window = this.captionWindow(attachedWindowId)
    if (!check || check.windowId || !attachedWindowId || !window) return
    try {
      check.grant = application.get('VoiceSessionService').grantReservedSystemSound(window.webContents)
    } catch (error) {
      logger.warn('The caption window may not check system sound', error as Error)
      check.finish(undefined)
      return
    }
    check.windowId = attachedWindowId
    application
      .get('IpcApiService')
      .send(attachedWindowId, 'ai.interpretation.system_sound.check_requested', { checkId: check.checkId })
  }

  private followSession(state: InterpretationSessionState): void {
    this.sessionState = state
    if (state.phase === 'starting') {
      this.listeningSessionId = undefined
      this.pendingUnavailableSessionId = undefined
      for (const capture of Object.values(this.captures)) capture.reset()
      this.mixer.reset()
      this.cutOffSpeech.reset()
      return
    }

    if (state.phase !== 'idle' && this.takesAudio(state)) {
      if (this.pendingUnavailableSessionId === state.sessionId && state.phase !== 'switching') {
        this.pendingUnavailableSessionId = undefined
        application.get('InterpretationSessionService').pause(state.sessionId, this.unavailableReason())
        return
      }
      if (this.listeningSessionId !== state.sessionId) {
        this.listeningSessionId = state.sessionId
        this.pendingUnavailableSessionId = undefined
        this.levels.clear()
        for (const source of this.sources) this.captures[source].begin(state.sessionId)
      }
      return
    }
    this.stopListening()
  }

  /** The phase alone does not tell: a paused session also goes through `switching`. */
  private takesAudio(state: Exclude<InterpretationSessionState, { phase: 'idle' }>): boolean {
    if (state.sessionId !== this.audioSessionId) return false
    const clock = application.get('InterpretationSessionService').getClock(state.sessionId)
    return LISTENING_PHASES.includes(state.phase) && clock?.running === true
  }

  private stopListening(): void {
    this.listeningSessionId = undefined
    this.pendingUnavailableSessionId = undefined
    for (const source of this.sources) this.captures[source].end()
    const { audioSessionId } = this
    if (!audioSessionId) return
    for (const { source, ...left } of this.mixer.end()) this.reportLost(source, audioSessionId, left)
    this.reportCutOffSpeech(audioSessionId)
  }

  /** Another source is heard, or still has its few seconds to come back. */
  private goesOnWithout(source: InterpretationSoundSource): boolean {
    return this.sources.some((other) => other !== source && ['on', 'opening'].includes(this.captures[other].status))
  }

  private handleNothingLeft(sessionId: string): void {
    if (this.sessionState.phase === 'switching') {
      // The clock runs on until the change is done, and all of that time is missing.
      for (const source of this.sources) this.captures[source].giveUp()
      this.pendingUnavailableSessionId = sessionId
      return
    }
    this.stopListening()
    if (this.sessionState.phase === 'running' || this.sessionState.phase === 'reconnecting') {
      application.get('InterpretationSessionService').pause(sessionId, this.unavailableReason())
    }
  }

  private unavailableReason(): InterpretationPauseReason {
    return this.sources.length === 1 ? UNAVAILABLE_REASONS[this.sources[0]] : 'sound-unavailable'
  }

  private reportGap(source: InterpretationSoundSource, sessionId: string, gap: InterpretationGap): void {
    const named = this.sources.length === 1 ? gap : { ...gap, missing: source }
    application.get('InterpretationSessionService').reportGap(sessionId, named)
  }

  /** It was heard, but did not get into the mix. */
  private reportLost(
    source: InterpretationSoundSource,
    sessionId: string,
    { fromFrame, toFrame }: { readonly fromFrame: number; readonly toFrame: number },
    reason: InterpretationGap['reason'] = 'audio-lost'
  ): void {
    this.reportGap(source, sessionId, {
      fromMs: Math.round(fromFrame / FRAMES_PER_MS),
      toMs: Math.round(toFrame / FRAMES_PER_MS),
      reason
    })
  }

  private reportCutOffSpeech(sessionId: string): void {
    const missed = this.cutOffSpeech.take()
    if (missed) this.reportLost('microphone', sessionId, missed, 'reading-aloud')
  }

  private handleCaptureChanged(source: InterpretationSoundSource): void {
    if (this.captures[source].status !== 'on') {
      this.levels.delete(source)
      const late = this.mixer.release(source)
      if (late && this.audioSessionId) this.reportLost(source, this.audioSessionId, late)
    }
    if (source === 'microphone') this.broadcastState()
    else this.broadcastSystemSoundState()
  }

  private requests(): readonly InterpretationCaptureRequest[] {
    return this.sources.flatMap((source) => this.captures[source].request ?? [])
  }

  private sendRequests(): void {
    if (!this.attachedWindowId || !this.captionWindow(this.attachedWindowId)) return
    application.get('IpcApiService').send(this.attachedWindowId, 'ai.interpretation.capture.requested', this.requests())
  }

  private grant(source: InterpretationSoundSource): Disposable | undefined {
    const window = this.captionWindow(this.attachedWindowId)
    if (!window) return undefined
    const voice = application.get('VoiceSessionService')
    try {
      return source === 'microphone'
        ? voice.grantReservedMicrophone(window.webContents)
        : voice.grantReservedSystemSound(window.webContents)
    } catch (error) {
      logger.warn('The caption window may not open a source', { source, error })
      throw error
    }
  }

  private handleAutoGainPreferenceChange(enabled: boolean): void {
    if (enabled === this.autoGainEnabled) return
    this.autoGainEnabled = enabled
    if (enabled) for (const capture of Object.values(this.captures)) capture.resetGain()
  }

  private handleWindowDestroyed(windowId: string): void {
    if (this.attachedWindowId !== windowId) return
    this.attachedWindowId = undefined
    this.stopListening()
    for (const capture of Object.values(this.captures)) capture.settle()
  }

  private findCapture(senderId: string | null, captureId: string): SourceCapture | undefined {
    if (senderId === null || this.attachedWindowId !== senderId || !this.captionWindow(senderId)) return undefined
    return Object.values(this.captures).find((capture) => capture.captureId === captureId)
  }

  private captionWindow(senderId: string | null | undefined) {
    if (!senderId) return undefined
    const wm = application.get('WindowManager')
    if (wm.getWindowType(senderId) !== WindowType.InterpretationCaption) return undefined
    const window = wm.getWindow(senderId)
    return window && !window.isDestroyed() ? window : undefined
  }

  private elapsedOf(sessionId: string): number {
    return application.get('InterpretationSessionService').getClock(sessionId)?.elapsedMs ?? 0
  }

  private async openSystemPage(open: () => Promise<void>): Promise<void> {
    try {
      await open()
    } catch (error) {
      if (error instanceof VoiceRuntimeError && error.reason === 'unsupported') {
        throw new InterpretationRuntimeError('unsupported')
      }
      throw error
    }
  }

  private updatePermission(next: MicrophonePermission): void {
    if (next === this.permission) return
    this.permission = next
    this.broadcastState()
  }

  private updateSystemSoundPermission(next: InterpretationSystemSoundState['permission']): void {
    if (next === this.systemSoundPermission) return
    this.systemSoundPermission = next
    this.broadcastSystemSoundState()
  }

  private updateOwnSound(excluded: boolean): void {
    const next = excluded ? 'excluded' : 'included'
    if (next === this.ownSound) return
    this.ownSound = next
    this.broadcastSystemSoundState()
  }

  private buildState(): InterpretationMicrophoneState {
    const { status, device } = this.captures.microphone
    return {
      permission: this.permission,
      capture: status,
      ...(status === 'on' && device !== undefined && { device })
    }
  }

  private broadcastState(): void {
    application.get('IpcApiService').broadcast('ai.interpretation.microphone.state_changed', this.buildState())
  }

  private broadcastSystemSoundState(): void {
    application
      .get('IpcApiService')
      .broadcast('ai.interpretation.system_sound.state_changed', this.getSystemSoundState())
  }
}
