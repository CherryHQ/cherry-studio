import { randomUUID } from 'node:crypto'

import { isEqual } from 'es-toolkit/compat'

import { application } from '@application'
import { loggerService } from '@logger'
import {
  BaseService,
  DependsOn,
  type Disposable,
  Emitter,
  type Event,
  Injectable,
  Phase,
  ServicePhase,
  toDisposable
} from '@main/core/lifecycle'
import { openRouteInMainWindow } from '@main/services/mainWindowNavigation'
import {
  type CaptionSegment,
  LIVE_INTERPRETER_PLUGIN_ID,
  type InterpretationClock,
  type InterpretationDirection,
  type InterpretationEngineIdentity,
  type InterpretationEngineInfo,
  type InterpretationEngineStatus,
  type InterpretationGap,
  type InterpretationListeningState,
  type InterpretationModelChoice,
  type InterpretationPauseReason,
  type InterpretationPhase,
  type InterpretationSessionEvent,
  type InterpretationSessionState,
  type InterpretationSnapshot
} from '@shared/ai/interpretation'
import type { SpeechPcmChunk } from '@shared/ai/voice'
import type { InterpretationErrorReason } from '@shared/ipc/errors/interpretation'
import type { InputFor } from '@shared/ipc/types'
import { chosenEngine, directionsOf } from '@shared/utils/interpretationSetup'

import { CaptionTranscript } from './CaptionTranscript'
import { qwenEngines } from './cloudEngine/qwen/qwenEngines'
import type { InterpretationEngine, InterpretationEngineEvent, InterpretationEngineRun } from './engineTypes'
import { interpretationErrorReason, InterpretationRuntimeError } from './InterpretationRuntimeError'
import { localEngine } from './localEngine/localEngine'
import { SessionClock } from './SessionClock'
import type { SpeakerRun } from './speakers/SpeakerRun'

const logger = loggerService.withContext('InterpretationSessionService')

const SETTLE_TIMEOUT_MS = 5_000
/** How long after its end a session may still report a gap once the next one has started. */
const LATE_GAP_MS = 5_000
const FRAMES_PER_MS = 16
const WORKING_PHASES: readonly InterpretationPhase[] = ['starting', 'running', 'switching', 'reconnecting', 'stopping']
const NOT_READY_REASONS: Record<Exclude<InterpretationEngineStatus, 'ready'>, InterpretationErrorReason> = {
  'needs-download': 'model_required',
  installing: 'model_installing',
  'needs-key': 'key_required',
  'unsupported-provider': 'provider_unsupported',
  unsupported: 'unsupported'
}

type EngineCommand = (controls: InterpretationEngineRun) => Promise<void>
/** One start of the engine. Changing the direction may replace it within the same session. */
type Run = {
  readonly index: number
  readonly controller: AbortController
  /** Absent until the engine is ready. */
  controls?: InterpretationEngineRun
  paused: boolean
  finished?: Promise<void>
}
type Session = {
  readonly id: string
  readonly startedAt: number
  readonly engine: InterpretationEngine
  readonly identity: InterpretationEngineIdentity
  readonly labelsSpeakers: boolean
  readonly audio: Disposable
  directions: readonly InterpretationDirection[]
  run: Run
  connected: boolean
  /** Tail of the calls to the engine, which run one at a time. */
  commands: Promise<void>
  /** Audio that arrived while no run could take it. */
  lost?: { readonly fromFrame: number; readonly toFrame: number }
  speakers?: SpeakerRun
  stopping?: Promise<InterpretationSessionState>
  ending?: Promise<InterpretationSessionState>
}
export type LateGap = { readonly sessionId: string; readonly gap: InterpretationGap }
type EngineInfo = Awaited<ReturnType<InterpretationEngine['getInfo']>>
type SessionOutcome = { phase: 'stopped' } | { phase: 'failed'; reason: InterpretationErrorReason }
type EventBody = InterpretationSessionEvent extends infer Event
  ? Event extends InterpretationSessionEvent
    ? Omit<Event, 'sequence' | 'sessionId'>
    : never
  : never

/** Whether an engine did its work in the time it has to settle a segment. */
async function inTime(work: Promise<void>): Promise<boolean> {
  const timeout = Promise.withResolvers<boolean>()
  const timer = setTimeout(() => timeout.resolve(false), SETTLE_TIMEOUT_MS)
  try {
    return await Promise.race([work.then(() => true), timeout.promise])
  } finally {
    clearTimeout(timer)
  }
}

function identityOf(id: string, info: EngineInfo): InterpretationEngineIdentity {
  const { name, demo } = info
  const identity = { id, name, ...(demo && { demo }) }
  if (info.kind === 'local') return { ...identity, kind: info.kind }
  const { kind, service, providerId } = info
  return { ...identity, kind, service, ...(providerId && { providerId }) }
}

const newRun = (index: number): Run => ({ index, controller: new AbortController(), paused: false })

/**
 * Runs one interpretation session at a time and publishes its captions to every window.
 * A session belongs to no window, has no time limit, and never changes engine.
 */
@Injectable('InterpretationSessionService')
@ServicePhase(Phase.WhenReady)
@DependsOn([
  'VoiceSessionService',
  'PowerService',
  'LocalModelService',
  'AsrInferenceService',
  'TranslationInferenceService'
])
export class InterpretationSessionService extends BaseService {
  private readonly engines = new Map<string, InterpretationEngine>()
  private accepting = false
  private admitting = false
  private prepareAudio?: (sessionId: string, signal: AbortSignal) => Promise<void>
  /** Why to pause as soon as the engine is ready. No audio is taken while it is set. */
  private pauseWhenReady?: InterpretationPauseReason
  /** Only while a session is active; the state and transcript outlive it. */
  private session?: Session
  private sessionState: InterpretationSessionState = { phase: 'idle' }
  private transcript = new CaptionTranscript()
  private listening?: InterpretationListeningState
  private clock = new SessionClock()
  private sequence = 0
  private sleepHold?: Disposable
  private readonly _onStateChanged = new Emitter<InterpretationSessionState>()
  /** For the main process. Windows receive the same states in `ai.interpretation.session_event`. */
  readonly onStateChanged: Event<InterpretationSessionState> = this._onStateChanged.event
  private readonly _onTextDropped = new Emitter<string>()
  /** For the main process, once per session: its text is gone, cleared or replaced by the next session. */
  readonly onTextDropped: Event<string> = this._onTextDropped.event
  private readonly _onLateGap = new Emitter<LateGap>()
  /** For the main process: a gap became known only after its session had ended, or even been replaced. */
  readonly onLateGap: Event<LateGap> = this._onLateGap.event
  private lastEnd?: { readonly sessionId: string; readonly at: number }
  private readonly _onSessionEvent = new Emitter<InterpretationSessionEvent>()
  /** For the main process: everything that windows receive in `ai.interpretation.session_event`. */
  readonly onSessionEvent: Event<InterpretationSessionEvent> = this._onSessionEvent.event
  private readonly _onAudio = new Emitter<SpeechPcmChunk>()
  /** The sound that the engine of the active session receives, for others who listen to it. They must not block. */
  readonly onAudio: Event<SpeechPcmChunk> = this._onAudio.event

  protected override async onInit(): Promise<void> {
    const power = application.get('PowerService')
    this.registerDisposable(power.onSuspend(() => this.handlePowerInterruption('system-sleep')))
    this.registerDisposable(power.onLockScreen(() => this.handlePowerInterruption('screen-locked')))
    for (const engine of [localEngine, ...qwenEngines]) this.registerDisposable(this.registerEngine(engine))
    this.registerDisposable(
      application.get('PreferenceService').subscribeChange('feature.interpretation.enabled', (enabled) => {
        if (enabled) return
        void this.disable().catch((error: unknown) => {
          logger.error('Could not clear the disabled interpretation session', { error })
        })
      })
    )
    if (import.meta.env.DEV) {
      const { scriptedEngines } = await import('./scriptedEngine/scriptedEngines')
      for (const engine of scriptedEngines) this.registerDisposable(this.registerEngine(engine))
    }
    this.accepting = true
  }

  protected override async onStop(): Promise<void> {
    this.accepting = false
    if (this.session) await this.end(this.session, { phase: 'stopped' })
  }

  protected override onDestroy(): void {
    this._onStateChanged.dispose()
    this._onTextDropped.dispose()
    this._onLateGap.dispose()
    this._onSessionEvent.dispose()
    this._onAudio.dispose()
  }

  registerEngine(engine: InterpretationEngine): Disposable {
    if (this.engines.has(engine.id)) throw new Error(`Interpretation engine already registered: ${engine.id}`)
    this.engines.set(engine.id, engine)
    return toDisposable(() => this.engines.delete(engine.id))
  }

  /**
   * Lets the microphone layer check or request access before the engine starts.
   * Not called for an engine that does not use the microphone.
   */
  registerAudioSource(prepare: (sessionId: string, signal: AbortSignal) => Promise<void>): Disposable {
    if (this.prepareAudio) throw new Error('Interpretation audio source already registered')
    this.prepareAudio = prepare
    return toDisposable(() => {
      if (this.prepareAudio === prepare) this.prepareAudio = undefined
    })
  }

  async listEngines(): Promise<InterpretationEngineInfo[]> {
    const infos = await Promise.all(
      [...this.engines.values()].map(async (engine) => {
        try {
          return { ...(await engine.getInfo()), id: engine.id }
        } catch {
          logger.warn('Interpretation engine did not report its information', { engineId: engine.id })
          return undefined
        }
      })
    )
    return infos.filter((info) => info !== undefined)
  }

  listModels(): InterpretationModelChoice[] {
    return [...this.engines.values()].flatMap(
      (engine) => engine.listModels?.().map((model) => ({ ...model, engineId: engine.id })) ?? []
    )
  }

  /** Whether the engine of the active session says who speaks. */
  get labelsSpeakers(): boolean {
    return this.session?.labelsSpeakers ?? false
  }

  /** The admitted session owns the speaker process until its exit, even if the observer stops earlier. */
  attachSpeakers(sessionId: string, listen: () => SpeakerRun | undefined): SpeakerRun | undefined {
    const session = this.session
    if (session?.id !== sessionId || session.stopping || session.ending) return undefined
    session.speakers = listen()
    return session.speakers
  }

  getSnapshot(): InterpretationSnapshot {
    return {
      sequence: this.sequence,
      state: this.sessionState,
      clock: this.clock.read(),
      segments: this.transcript.segments,
      gaps: [...this.transcript.gaps],
      ...(this.listening && { listening: this.listening })
    }
  }

  /** Rejects when the session is not admitted. Once it is, every outcome is a state event. */
  async start(input: InputFor<'ai.interpretation.session.start'>): Promise<InterpretationSessionState> {
    this.assertAccepting()
    if (this.admitting || this.session) throw new InterpretationRuntimeError('busy')
    const engine = this.engines.get(input.engineId)
    if (!engine) throw new InterpretationRuntimeError('engine_not_found')
    this.admitting = true
    this.pauseWhenReady = undefined
    try {
      const info = await this.admit(engine, input.directions)
      const audio = await this.reserveAudio()
      try {
        this.assertAccepting()
      } catch (error) {
        audio.dispose()
        throw error
      }
      const session: Session = {
        id: randomUUID(),
        startedAt: Date.now(),
        engine,
        identity: identityOf(engine.id, info),
        labelsSpeakers: info.speakers,
        audio,
        directions: input.directions,
        run: newRun(0),
        connected: true,
        commands: Promise.resolve()
      }
      const replaced =
        this.sessionState.phase !== 'idle' && this.transcript.segments.length ? this.sessionState.sessionId : undefined
      this.session = session
      this.transcript = new CaptionTranscript()
      this.clock = new SessionClock()
      const state = this.transition(session, { phase: 'starting' })
      if (replaced) this._onTextDropped.fire(replaced)
      void this.launch(session)
      return state
    } finally {
      this.admitting = false
    }
  }

  /**
   * Keeps the session, its captions and its engine. Rejects without changing anything if the engine cannot take
   * the directions. Resolves in phase `switching`; the session then returns to what it was doing.
   */
  async setDirections(
    sessionId: string,
    directions: readonly InterpretationDirection[]
  ): Promise<InterpretationSessionState> {
    await this.admit(this.requireSwitchable(sessionId).engine, directions)
    // The session may have been paused, stopped or switched while the engine answered.
    const session = this.requireSwitchable(sessionId)
    if (isEqual(session.directions, directions)) return this.sessionState
    if (this.sessionState.phase === 'paused') this.pauseWhenReady = this.sessionState.reason
    session.directions = directions
    this.listening = undefined
    const state = this.transition(session, { phase: 'switching' })
    void this.switchDirections(session)
    return state
  }

  /** A paused session keeps the reason it was first paused for. */
  pause(sessionId: string, reason: InterpretationPauseReason = 'user'): InterpretationSessionState {
    const session = this.requireSession(sessionId)
    if (this.sessionState.phase === 'paused') return this.sessionState
    if (!this.isListening()) throw new InterpretationRuntimeError('invalid_request')
    return this.hold(session, reason)
  }

  resume(sessionId: string): InterpretationSessionState {
    const session = this.requireSession(sessionId)
    if (this.isListening()) return this.sessionState
    if (this.sessionState.phase !== 'paused') throw new InterpretationRuntimeError('invalid_request')
    const state = this.transition(session, { phase: session.connected ? 'running' : 'reconnecting' })
    session.run.paused = false
    void this.command(session, (controls) => controls.resume())
    return state
  }

  /** Also accepts the session that ended last, so a late stop is harmless. */
  async stop(sessionId: string): Promise<InterpretationSessionState> {
    const state = this.sessionState
    if (!this.session && state.phase !== 'idle' && state.sessionId === sessionId) return state
    const session = this.requireSession(sessionId, true)
    if (session.stopping) return session.stopping
    if (session.ending) return session.ending
    const stopping = Promise.withResolvers<InterpretationSessionState>()
    session.stopping = stopping.promise
    void this.drain(session).then(stopping.resolve, stopping.reject)
    return stopping.promise
  }

  /** For shortcuts: ends the session, or starts one. */
  async toggle(): Promise<void> {
    if (this.session) await this.stop(this.session.id)
    else await this.startSaved()
  }

  /** For shortcuts, the tray and the icon: starts with the saved engine and languages, or opens the page that says why not. */
  async startSaved(): Promise<void> {
    const preferences = application.get('PreferenceService')
    try {
      const engine = chosenEngine(await this.listEngines(), preferences.get('feature.interpretation.engine'))
      if (!engine) throw new InterpretationRuntimeError('engine_not_found')
      const directions = directionsOf(preferences.get('feature.interpretation.languages'))
      await this.start({ engineId: engine.id, directions })
    } catch (error) {
      // Pressed twice: the first start is still under way.
      if (this.admitting || this.session) return
      logger.warn('A session could not start outside the plugin page', error as Error)
      // The page says what is missing.
      openRouteInMainWindow(`/app/marketplace/plugins/${LIVE_INTERPRETER_PLUGIN_ID}`)
    }
  }

  /** For shortcuts: does nothing while the session cannot be paused or resumed. */
  togglePause(): void {
    if (!this.session) return
    if (this.sessionState.phase === 'paused') this.resume(this.session.id)
    else if (this.isListening()) this.pause(this.session.id)
  }

  /**
   * Says who speaks in a caption, for whoever listens besides the engine. It may come after the caption was shown
   * and after the session ended, and later revisions keep it. Without a speaker it takes back what was said before.
   * Ignored once that caption is gone.
   */
  labelSpeaker(sessionId: string, segmentId: string, speakerId: string | undefined): void {
    if (!this.isLatest(sessionId)) return
    const change = this.transcript.label(segmentId, speakerId)
    if (change) this.publish(sessionId, { type: 'speaker', ...change })
  }

  /** Tells the engine where someone else began to speak, so that a caption does not hold two people. */
  reportTurn(sessionId: string, atMs: number): void {
    const session = this.session
    if (session?.id === sessionId && !session.stopping && !session.ending) session.run.controls?.beginTurn?.(atMs)
  }

  /** Names a speaker in all captions, earlier and later ones. An empty name takes it away again. */
  renameSpeaker(sessionId: string, speakerId: string, name: string): void {
    const change = this.isLatest(sessionId) ? this.transcript.rename(speakerId, name) : undefined
    if (!change) throw new InterpretationRuntimeError('invalid_request')
    this.publish(sessionId, { type: 'speaker', ...change })
  }

  /**
   * Deletes what was said in the session that ended last; how and when it ended stays. Rejects for any other
   * session, so it can delete neither text that is still being written nor that of a newer session.
   */
  clearTranscript(sessionId: string): void {
    const state = this.sessionState
    if (this.session || state.phase === 'idle' || state.sessionId !== sessionId) {
      throw new InterpretationRuntimeError('invalid_request')
    }
    const hadText = this.transcript.segments.length > 0
    this.transcript = new CaptionTranscript()
    this.publish(sessionId, { type: 'cleared' })
    if (hadText) this._onTextDropped.fire(sessionId)
  }

  /**
   * Boundary for microphone capture. Returns whether the engine took the chunk: audio is ignored unless this
   * session is running, reconnecting or switching. `startFrame` counts captured frames only, so it continues
   * after a pause. Chunks that arrive while the engine restarts are lost and become a gap.
   */
  writeAudio(sessionId: string, chunk: SpeechPcmChunk): boolean {
    const session = this.session
    if (session?.id !== sessionId || session.ending) return false
    if (!this.isListening()) {
      if (this.sessionState.phase !== 'switching' || this.pauseWhenReady) return false
      if (!session.run.controls?.setDirections) {
        const toFrame = chunk.startFrame + chunk.samples.length
        session.lost = { fromFrame: session.lost?.fromFrame ?? chunk.startFrame, toFrame }
        return false
      }
    }
    try {
      session.run.controls!.write(chunk)
    } catch (error) {
      this.fail(session, error)
      return false
    }
    if (session.ending) return false
    this._onAudio.fire(chunk)
    return true
  }

  /** Boundary for voice detection. Repeated and late reports are ignored. */
  reportListening(sessionId: string, listening: InterpretationListeningState): void {
    if (this.session?.id !== sessionId || this.session.ending || !this.isListening() || this.listening === listening) {
      return
    }
    this.listening = listening
    this.publish(sessionId, { type: 'listening', listening })
  }

  /**
   * Records a span of session time where audio could not be delivered. Also accepts the session that ended last:
   * its transcript is still shown, and only its end tells how long the span was. When the next session has replaced
   * it, only `onLateGap` learns of the gap, and only for a few seconds.
   */
  reportGap(sessionId: string, gap: InterpretationGap): boolean {
    if (gap.fromMs < 0 || gap.toMs <= gap.fromMs) return false
    if (this.isLatest(sessionId)) this.addGap({ id: sessionId }, gap)
    else if (this.lastEnd?.sessionId !== sessionId || performance.now() - this.lastEnd.at > LATE_GAP_MS) return false
    if (this.session?.id !== sessionId) this._onLateGap.fire({ sessionId, gap })
    return true
  }

  /** Of the current session or the one that ended last. Runs exactly while it takes audio, also while switching. */
  getClock(sessionId: string): InterpretationClock | undefined {
    return this.isLatest(sessionId) ? this.clock.read() : undefined
  }

  failSession(sessionId: string, reason: InterpretationErrorReason): boolean {
    if (this.session?.id !== sessionId) return false
    this.fail(this.session, new InterpretationRuntimeError(reason))
    return true
  }

  private async disable(): Promise<void> {
    const { sessionState, session } = this
    if (sessionState.phase === 'idle') return
    const ending = session && this.end(session, { phase: 'stopped' })
    if (this.session) await ending
    if (!this.session && this.isLatest(sessionState.sessionId)) this.clearTranscript(sessionState.sessionId)
  }

  private assertAccepting(): void {
    if (!this.accepting) throw new InterpretationRuntimeError('service_stopped')
    if (!application.get('PreferenceService').get('feature.interpretation.enabled'))
      throw new InterpretationRuntimeError('plugin_disabled')
  }

  /** Rejects with the reason why the engine cannot interpret these directions now. */
  private async admit(
    engine: InterpretationEngine,
    directions: readonly InterpretationDirection[]
  ): Promise<EngineInfo> {
    const info = await engine.getInfo()
    if (info.status !== 'ready') throw new InterpretationRuntimeError(NOT_READY_REASONS[info.status])
    const supported = directions.every(({ source, target }) =>
      info.languages.some((language) => language.source === source && language.target === target)
    )
    if (!supported) throw new InterpretationRuntimeError('language_unsupported')
    return info
  }

  private async launch(session: Session): Promise<void> {
    try {
      if (session.engine.usesMicrophone !== false) {
        await this.prepareAudio?.(session.id, session.run.controller.signal)
      }
      if (this.session !== session || session.run.controller.signal.aborted) return
      await this.startRun(session)
      if (this.session === session && !session.stopping && !session.ending) this.listen(session)
    } catch (error) {
      this.fail(session, error)
    }
  }

  private async startRun(session: Session): Promise<void> {
    const { run } = session
    run.controls = await session.engine.start({
      directions: session.directions,
      startMs: this.clock.read().elapsedMs,
      signal: run.controller.signal,
      emit: (event) => {
        // An ended run may still flush callbacks, and the transcript may already belong to a new session.
        if (this.session === session && session.run === run && !session.ending) this.receive(session, event)
      }
    })
  }

  private async switchDirections(session: Session): Promise<void> {
    // A stop, a failure or the end of the service takes over from here on.
    const superseded = () => this.session !== session || session.ending || this.sessionState.phase !== 'switching'
    const { run } = session
    try {
      let switched = false
      if (run.controls!.setDirections) {
        switched = await inTime(this.command(session, (controls) => controls.setDirections!(session.directions)))
      } else {
        await this.finish(session)
      }
      if (superseded()) return
      if (!switched) {
        // Replaced before it is aborted, so that nothing it still reports or rejects reaches the session.
        session.run = newRun(run.index + 1)
        session.commands = Promise.resolve()
        session.connected = true
        run.controller.abort()
        await this.startRun(session)
      }
      if (!superseded()) this.listen(session)
    } catch (error) {
      this.fail(session, error)
    }
  }

  /** The engine is ready: take audio, unless something asked for a pause in the meantime. */
  private listen(session: Session): void {
    this.reportLostAudio(session)
    const reason = this.pauseWhenReady
    this.pauseWhenReady = undefined
    if (reason) this.hold(session, reason)
    else this.transition(session, { phase: session.connected ? 'running' : 'reconnecting' })
  }

  private hold(session: Session, reason: InterpretationPauseReason): InterpretationSessionState {
    this.listening = undefined
    const state = this.transition(session, { phase: 'paused', reason })
    if (!session.run.paused) {
      session.run.paused = true
      void this.command(session, (controls) => controls.pause())
    }
    return state
  }

  private receive(session: Session, event: InterpretationEngineEvent): void {
    switch (event.type) {
      case 'segment': {
        // A restarted engine counts from the beginning again.
        const { index } = session.run
        const segment = index ? { ...event.segment, id: `run-${index}:${event.segment.id}` } : event.segment
        const published = this.transcript.apply(segment)
        if (published) {
          this.publish(session.id, { type: 'segment', segment: published })
        } else {
          logger.debug('Ignored a caption revision', { sessionId: session.id, revision: segment.revision })
        }
        return
      }
      case 'gap':
        this.addGap(session, event.gap)
        return
      case 'listening':
        this.reportListening(session.id, event.listening)
        return
      case 'connection':
        if (session.connected === event.connected) return
        session.connected = event.connected
        if (this.isListening()) this.transition(session, { phase: event.connected ? 'running' : 'reconnecting' })
        return
      case 'failed':
        this.fail(session, new InterpretationRuntimeError(event.reason))
    }
  }

  private addGap(session: Pick<Session, 'id'>, gap: InterpretationGap): void {
    this.transcript.gaps.push(gap)
    this.publish(session.id, { type: 'gap', gap })
  }

  private reportLostAudio(session: Session): void {
    if (!session.lost) return
    const { fromFrame, toFrame } = session.lost
    session.lost = undefined
    this.addGap(session, {
      fromMs: Math.round(fromFrame / FRAMES_PER_MS),
      toMs: Math.round(toFrame / FRAMES_PER_MS),
      reason: 'direction-change'
    })
  }

  private command(session: Session, work: EngineCommand): Promise<void> {
    const { run } = session
    session.commands = this.afterCommands(session, work)
    session.commands.catch((error: unknown) => {
      if (session.run === run) this.fail(session, error)
    })
    return session.commands
  }

  /** A run may be aborted while an earlier command is still pending; it gets no further ones then. */
  private async afterCommands(session: Session, work: EngineCommand): Promise<void> {
    const { run } = session
    await session.commands
    if (!run.controller.signal.aborted) await work(run.controls!)
  }

  private async drain(session: Session): Promise<InterpretationSessionState> {
    this.listening = undefined
    this.transition(session, { phase: 'stopping' })
    if (session.run.controls && !session.ending) await this.finish(session, true)
    return this.end(session, { phase: 'stopped' })
  }

  /** The engine and, on stop, the speaker model share the same window for settling. */
  private async finish(session: Session, settleSpeakers = false): Promise<void> {
    const { run } = session
    run.finished ??= this.afterCommands(session, (controls) => controls.stop())
    const work = settleSpeakers
      ? run.finished.then(() => (session.ending ? undefined : session.speakers?.settle()))
      : run.finished
    const finished = await inTime(work).catch(() => false)
    if (!finished) {
      logger.warn('Interpretation did not finish its last segment', {
        sessionId: session.id,
        engineId: session.engine.id
      })
    }
  }

  private fail(session: Session, error: unknown): void {
    if (this.session !== session || session.ending) return
    const reason = interpretationErrorReason(error)
    logger.warn('Interpretation engine failed', { sessionId: session.id, engineId: session.engine.id, reason })
    const outcome: SessionOutcome = session.stopping ? { phase: 'stopped' } : { phase: 'failed', reason }
    void this.end(session, outcome).catch((error: unknown) => {
      logger.error('Interpretation session cleanup failed', { sessionId: session.id, error })
    })
  }

  private async end(session: Session, outcome: SessionOutcome): Promise<InterpretationSessionState> {
    if (session.ending) return session.ending
    if (this.session !== session) return this.sessionState
    const ending = Promise.withResolvers<InterpretationSessionState>()
    session.ending = ending.promise
    void this.release(session, outcome).then(ending.resolve, ending.reject)
    return session.ending
  }

  private async release(session: Session, outcome: SessionOutcome): Promise<InterpretationSessionState> {
    this.listening = undefined
    this.clock.stop()
    session.run.controller.abort()
    session.audio.dispose()
    const speakerExit = session.speakers?.end()
    this.reportLostAudio(session)
    if (speakerExit) await speakerExit
    this.session = undefined
    this.lastEnd = { sessionId: session.id, at: performance.now() }
    return this.transition(session, outcome)
  }

  private transition(
    session: Session,
    next:
      | SessionOutcome
      | { phase: 'paused'; reason: InterpretationPauseReason }
      | { phase: Exclude<InterpretationPhase, 'idle' | 'paused' | SessionOutcome['phase']> }
  ): InterpretationSessionState {
    const { id: sessionId, startedAt, identity: engine, directions } = session
    const state: InterpretationSessionState = { sessionId, startedAt, engine, directions, ...next }
    this.sessionState = state
    if (this.isListening() || (state.phase === 'switching' && !this.pauseWhenReady)) this.clock.start()
    else this.clock.stop()
    if (WORKING_PHASES.includes(state.phase)) {
      this.sleepHold ??= application.get('PowerService').preventSleep('interpretation')
    } else {
      this.sleepHold?.dispose()
      this.sleepHold = undefined
    }
    logger.info('Interpretation state changed', { sessionId, engineId: engine.id, ...next })
    this.publish(sessionId, { type: 'state', state, clock: this.clock.read() })
    this._onStateChanged.fire(state)
    return state
  }

  private publish(sessionId: string, body: EventBody): void {
    const event: InterpretationSessionEvent = { ...body, sequence: ++this.sequence, sessionId }
    application.get('IpcApiService').broadcast('ai.interpretation.session_event', event)
    this._onSessionEvent.fire(event)
  }

  private async reserveAudio(): Promise<Disposable> {
    try {
      return await application.get('VoiceSessionService').reserveAudio()
    } catch {
      throw new InterpretationRuntimeError('busy')
    }
  }

  /** Also true for the session that ended last. */
  private isLatest(sessionId: string): boolean {
    return this.sessionState.phase !== 'idle' && this.sessionState.sessionId === sessionId
  }

  private requireSession(sessionId: string, duringCleanup = false): Session {
    if (this.session?.id !== sessionId || (!duringCleanup && this.session.ending)) {
      throw new InterpretationRuntimeError('invalid_request')
    }
    return this.session
  }

  private requireSwitchable(sessionId: string): Session {
    const session = this.requireSession(sessionId)
    if (!this.isListening() && this.sessionState.phase !== 'paused') {
      throw new InterpretationRuntimeError('invalid_request')
    }
    return session
  }

  private isListening(): boolean {
    return this.sessionState.phase === 'running' || this.sessionState.phase === 'reconnecting'
  }

  private handlePowerInterruption(reason: InterpretationPauseReason): void {
    const { phase } = this.sessionState
    if (this.session?.ending) return
    if (this.admitting || phase === 'starting' || phase === 'switching') {
      this.pauseWhenReady ??= reason
      // Stops the clock and says so, because windows count on by themselves.
      if (this.session && phase === 'switching') this.transition(this.session, { phase })
    } else if (this.session && this.isListening()) this.pause(this.session.id, reason)
  }
}
