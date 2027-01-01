import { randomUUID } from 'node:crypto'

import { application } from '@application'
import { loggerService } from '@logger'
import { startSpeech } from '@main/ai/voice/execution'
import { VoiceRuntimeError } from '@main/ai/voice/VoiceRuntimeError'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { WindowType } from '@main/core/window/types'
import type {
  CaptionSegment,
  InterpretationPhase,
  InterpretationSessionEvent,
  InterpretationSessionState,
  SpokenSample,
  SpokenTranslationProblem,
  SpokenTranslationState
} from '@shared/ai/interpretation'
import { MAX_SPEECH_SPEED, MIN_SPEECH_SPEED } from '@shared/ai/localVoice'
import { SpeechInputKind, SpeechOutputKind } from '@shared/ai/voice'
import type { InterpretationVoices } from '@shared/data/preference/preferenceTypes'
import type { InputFor } from '@shared/ipc/types'

import { InterpretationRuntimeError } from '../InterpretationRuntimeError'
import type { ListeningSource } from '../microphone/ownVoice'
import { type OwnVoiceRule, ownVoiceRule, SilentSpans } from './ownVoiceRule'
import { ReadingQueue, type WaitingSentence } from './ReadingQueue'
import { resolveSpokenVoice, type SpokenVoice } from './spokenVoices'
import { wavDurationMs } from './wavDuration'

const logger = loggerService.withContext('SpokenTranslationService')

/** The echo of a room and the delay of an output. */
const ECHO_MS = 500
/** How long the window may take beyond the length of the sound. */
const ANSWER_TIMEOUT_MS = 3_000
/** Nobody has to speak for this long before the voice begins, if the microphone is silent meanwhile. */
const PAUSE_MS = 1_000
/** With system sound, a sentence that is this old no longer waits for a pause, because a call may never make one. */
const LONGEST_WAIT_MS = 4_000
/** Beside a call, people in the room are heard for this long between two readings. Three in four clauses fit in. */
const LISTEN_BETWEEN_MS = 3_000
/** A longer wait for a pause could look as if the voice were broken. */
const UNEXPLAINED_WAIT_MS = 4_000
const SAMPLE_TIMEOUT_MS = 60_000
/** A sentence that waited for a pause is made again if it should be read this much faster by now. */
const NOTICEABLE_SPEED_UP = 0.1
const ENDED_PHASES: readonly InterpretationPhase[] = ['idle', 'stopped', 'failed']
const ENABLED_KEY = 'feature.interpretation.spoken.enabled'
const VOICES_KEY = 'feature.interpretation.spoken.voices'
const SPEED_KEY = 'feature.interpretation.spoken.speed'
const CATCH_UP_KEY = 'feature.interpretation.spoken.catch_up'
const HEADPHONES_KEY = 'feature.interpretation.spoken.headphones'

type Sound = { readonly audio: Uint8Array; readonly durationMs: number }
type Playback = {
  readonly readingId: string
  readonly language: string
  readonly timer: ReturnType<typeof setTimeout>
  readonly ended: PromiseWithResolvers<void>
}

/**
 * Reads the finished translations of a session aloud, one after another. It follows the session and never changes
 * it. The caption window plays the sound and decides nothing.
 */
@Injectable('SpokenTranslationService')
@ServicePhase(Phase.WhenReady)
@DependsOn([
  'InterpretationSessionService',
  'InterpretationMicrophoneService',
  'VoiceSessionService',
  'WindowManager',
  'PreferenceService',
  'IpcApiService'
])
export class SpokenTranslationService extends BaseService {
  private readonly queue = new ReadingQueue()
  private readonly voices = new Map<string, SpokenVoice>()
  /** Segments that were finished once. Only corrections follow, and those are not read. */
  private readonly finished = new Set<string>()
  private session: InterpretationSessionState = { phase: 'idle' }
  private windowId?: string
  /** The device that the window plays on. Null if the chosen one is missing; absent without a window. */
  private output?: string | null
  /** The window did not finish a reading, so its next one would not be heard either. */
  private unanswered = false
  /** Prepares and plays one sentence after another. Aborted to be silent. */
  private work?: AbortController
  private playback?: Playback
  private readonly silentSpans = new SilentSpans()
  /** Session time up to which the microphone was heard, and since when nobody has spoken. */
  private heardMs = 0
  private quietSinceMs = 0
  /** Session time up to which the latest reading kept the microphone silent. */
  private readUntilMs = 0
  private pause?: PromiseWithResolvers<void>
  /** Runs from the first wait for a pause until something is read or nothing waits any more. */
  private waitTimer?: ReturnType<typeof setTimeout>
  private spokenState: SpokenTranslationState = {}

  protected override onInit(): void {
    const preferences = application.get('PreferenceService')
    this.registerDisposable(
      application.get('InterpretationSessionService').onSessionEvent((event) => this.followSession(event))
    )
    this.registerDisposable(
      application.get('InterpretationMicrophoneService').connectOwnVoice({
        silence: (chunk) => this.silentSpans.silence(chunk),
        heard: (untilMs, speaking) => this.hear(untilMs, speaking)
      })
    )
    this.registerDisposable(
      application.get('WindowManager').onWindowDestroyedByType(WindowType.InterpretationCaption, ({ id }) => {
        if (id === this.windowId) this.loseWindow()
      })
    )
    this.registerDisposable(
      preferences.subscribeChange(ENABLED_KEY, (enabled) => {
        if (!enabled) this.silence()
        this.setProblem(this.lastingProblem())
      })
    )
    this.registerDisposable(
      preferences.subscribeChange(HEADPHONES_KEY, () => {
        // The microphone may hear now what it could not hear when the sentence began.
        this.interrupt()
        this.advance()
      })
    )
    this.registerDisposable(preferences.subscribeChange(VOICES_KEY, (voices) => this.changeVoices(voices)))
  }

  protected override onStop(): void {
    this.silence()
  }

  getState(): SpokenTranslationState {
    return this.spokenState
  }

  report(senderId: string | null, input: InputFor<'ai.interpretation.spoken.report'>): void {
    if (!senderId || application.get('WindowManager').getWindowType(senderId) !== WindowType.InterpretationCaption) {
      return
    }
    if (input.type === 'output') {
      this.interrupt()
      this.windowId = senderId
      this.output = input.deviceId
      this.unanswered = false
      if (this.output === null) this.queue.clear()
      this.setProblem(this.lastingProblem())
      this.advance()
      return
    }
    if (senderId !== this.windowId) return
    if (input.type === 'closed') {
      this.loseWindow()
      return
    }
    if (input.readingId !== this.playback?.readingId) return
    if (input.type === 'failed') this.setProblem({ reason: 'not-played' })
    this.endPlayback()
  }

  /**
   * Makes the sound of a sentence for the settings, which play it themselves. Refused while it would be heard by a
   * session or a dictation.
   */
  async sample({ language, text }: InputFor<'ai.interpretation.spoken.sample'>): Promise<SpokenSample> {
    await this.assertNobodyListens()
    try {
      const { audio } = await this.synthesize(language, text, 1, AbortSignal.timeout(SAMPLE_TIMEOUT_MS))
      // A session may have started in the meantime.
      await this.assertNobodyListens()
      return { audio }
    } catch (error) {
      if (error instanceof InterpretationRuntimeError) throw error
      return { problem: this.voiceProblem(language, error) }
    }
  }

  private async assertNobodyListens(): Promise<void> {
    const { phase } = this.session
    if (phase === 'paused') return
    if (!ENDED_PHASES.includes(phase)) throw new InterpretationRuntimeError('busy')
    try {
      // Refused during a dictation, and stops a message that is being read aloud.
      const hold = await application.get('VoiceSessionService').reserveAudio()
      hold.dispose()
    } catch {
      throw new InterpretationRuntimeError('busy')
    }
  }

  private followSession(event: InterpretationSessionEvent): void {
    if (event.type === 'segment') {
      if (event.segment.final) this.take(event.segment)
      return
    }
    if (event.type !== 'state') return
    this.session = event.state
    if (event.state.phase === 'starting') {
      this.finished.clear()
      this.voices.clear()
      this.silentSpans.clear()
      this.heardMs = this.quietSinceMs = this.readUntilMs = 0
      this.unanswered = false
      const problem = this.lastingProblem()
      this.publish(problem ? { problem } : {})
    }
    if (!this.isListening()) this.silence()
    this.followSources()
  }

  /** Only opened system sound can tell whether the voice is in it, so the answer may change while it is heard. */
  private followSources(): void {
    const problem = this.lastingProblem()
    const refused = problem?.reason === 'hears-own-sound'
    if (refused) this.silence()
    if (refused !== (this.spokenState.problem?.reason === 'hears-own-sound')) this.setProblem(problem)
    else if (this.hearsRoomAndCall() !== Boolean(this.spokenState.hearsRoomAndCall)) this.publish(this.spokenState)
  }

  private take({ id, startMs, source, translation }: CaptionSegment): void {
    if (this.finished.has(id)) return
    this.finished.add(id)
    const text = translation.settled.trim()
    const language = translation.lang
    // Speech that was not translated comes as its own translation.
    if (!text || language === source.lang || this.choices()[language] === null) return
    if (!this.isListening() || !this.output || this.unanswered || !this.isEnabled()) return
    if (this.rule() === 'do-not-read') return
    this.queue.add({ segmentId: id, startMs, finishedAt: Date.now(), language, text })
    this.advance()
  }

  private advance(): void {
    if (this.work) return
    const work = new AbortController()
    this.work = work
    void this.readAll(work).catch((error: unknown) => {
      logger.error('Reading translations aloud failed', error as Error)
      if (this.work === work) this.silence()
    })
  }

  private async readAll(work: AbortController): Promise<void> {
    while (this.work === work) {
      const next = this.next()
      if (!next) {
        this.work = undefined
        this.endWait()
        return
      }
      const { sentence, speedUp } = next
      const sound = await this.prepare(sentence, speedUp, work.signal)
      if (this.work !== work) return
      if (sound && this.mustWait()) {
        this.beginWait()
        await this.nextPause(work.signal)
        if (this.work !== work) return
        const now = this.next()
        if (now?.sentence !== sentence || now.speedUp - speedUp >= NOTICEABLE_SPEED_UP) continue
      }
      this.queue.keep((waiting) => waiting !== sentence)
      if (!sound) continue
      this.endWait()
      await this.play(sentence, sound)
    }
  }

  private next() {
    return this.queue.next(Date.now(), application.get('PreferenceService').get(CATCH_UP_KEY))
  }

  /** Resolves without a sound when the sentence cannot be read. The problem is then in the state. */
  private async prepare(
    { language, text }: WaitingSentence,
    speedUp: number,
    signal: AbortSignal
  ): Promise<Sound | undefined> {
    try {
      return await this.synthesize(language, text, speedUp, signal)
    } catch (error) {
      if (!signal.aborted) this.setProblem(this.voiceProblem(language, error))
      return undefined
    }
  }

  private async synthesize(language: string, text: string, speedUp: number, signal: AbortSignal): Promise<Sound> {
    const voice =
      this.voices.get(language) ?? (await resolveSpokenVoice(language, this.choices()[language] ?? undefined, signal))
    signal.throwIfAborted()
    this.voices.set(language, voice)
    const speed = application.get('PreferenceService').get(SPEED_KEY) * speedUp
    const execution = startSpeech(
      {
        modelId: voice.modelId,
        input: { kind: SpeechInputKind.Text, text },
        output: SpeechOutputKind.Audio,
        options: {
          voice: voice.voice,
          language: voice.language,
          speed: Math.min(MAX_SPEECH_SPEED, Math.max(MIN_SPEECH_SPEED, speed))
        }
      },
      signal
    )
    const result = await execution.output
    if (result.kind !== SpeechOutputKind.Audio) throw new VoiceRuntimeError('unsupported')
    return { audio: result.audio, durationMs: wavDurationMs(result.audio) }
  }

  private voiceProblem(language: string, error: unknown): SpokenTranslationProblem {
    this.voices.delete(language)
    const reason = error instanceof VoiceRuntimeError ? error.reason : 'operation_failed'
    logger.warn('A translation could not be turned into sound', { language, reason })
    const missing = ['voice_unavailable', 'model_required', 'unsupported'].includes(reason)
    return { reason: missing ? 'voice-unavailable' : 'voice-failed', language }
  }

  private hear(untilMs: number, speaking: boolean): void {
    this.heardMs = untilMs
    if (speaking) this.quietSinceMs = untilMs
    this.followSources()
    if (this.mustWait()) return
    this.pause?.resolve()
    this.pause = undefined
  }

  /** People must not be cut off by a voice that silences the microphone. What a call says is heard in any case. */
  private mustWait(): boolean {
    if (this.rule() !== 'silence-microphone' || this.heardMs - this.quietSinceMs >= PAUSE_MS) return false
    if (!this.hearsRoomAndCall()) return true
    const justRead = this.heardMs - this.readUntilMs < LISTEN_BETWEEN_MS
    return justRead || this.queue.oldestAge(Date.now()) < LONGEST_WAIT_MS
  }

  private nextPause(signal: AbortSignal): Promise<void> {
    const pause = Promise.withResolvers<void>()
    this.pause = pause
    signal.addEventListener('abort', () => pause.resolve(), { once: true })
    return pause.promise
  }

  /** Goes on when a newer sentence takes the place of the one that waited. */
  private beginWait(): void {
    this.waitTimer ??= setTimeout(() => {
      if (this.mustWait()) this.publish({ ...this.spokenState, waitingForPause: true })
      // The pause has come or the wait beside a call is over, and only the sound is still being made.
      else this.waitTimer = undefined
    }, UNEXPLAINED_WAIT_MS)
  }

  private endWait(): void {
    clearTimeout(this.waitTimer)
    this.waitTimer = undefined
    const { waitingForPause, ...state } = this.spokenState
    if (waitingForPause) this.publish(state)
  }

  private rule(): OwnVoiceRule {
    const headphones = application.get('PreferenceService').get(HEADPHONES_KEY)
    return ownVoiceRule(this.sources(), typeof this.output === 'string' && headphones.includes(this.output))
  }

  private hearsRoomAndCall(): boolean {
    if (ENDED_PHASES.includes(this.session.phase)) return false
    const kinds = this.sources().map(({ kind }) => kind)
    return kinds.includes('microphone') && kinds.includes('system-sound')
  }

  private sources(): readonly ListeningSource[] {
    if (this.session.phase === 'idle') return []
    return application.get('InterpretationMicrophoneService').getSources(this.session.sessionId)
  }

  /** Resolves when the sound has ended, for whatever reason. */
  private play({ segmentId, language }: WaitingSentence, { audio, durationMs }: Sound): Promise<void> {
    if (this.session.phase === 'idle' || !this.windowId) return Promise.resolve()
    const { sessionId } = this.session
    const readingId = randomUUID()
    const ended = Promise.withResolvers<void>()
    const timer = setTimeout(() => this.loseAnswer(), durationMs + ANSWER_TIMEOUT_MS)
    this.playback = { readingId, language, timer, ended }
    const fromMs = this.elapsed(sessionId)
    const microphoneSilent = this.rule() === 'silence-microphone'
    if (microphoneSilent) this.silentSpans.begin(fromMs)
    // Before the sound, so that whoever captures can be ready for it.
    const { problem } = this.spokenState
    const unsolved = problem && 'language' in problem && problem.language !== language
    this.publish({
      reading: { sessionId, segmentId, fromMs, microphoneSilent },
      ...(unsolved && { problem })
    })
    application.get('IpcApiService').send(this.windowId, 'ai.interpretation.spoken.requested', { readingId, audio })
    return ended.promise
  }

  private endPlayback(): void {
    const { playback } = this
    if (!playback) return
    this.playback = undefined
    clearTimeout(playback.timer)
    const { reading } = this.spokenState
    if (reading) {
      const clock = application.get('InterpretationSessionService').getClock(reading.sessionId)
      // Session time stands still after a pause or the end, so an echo would take its time from what follows.
      const toMs = Math.max(reading.fromMs, clock ? clock.elapsedMs + (clock.running ? ECHO_MS : 0) : reading.fromMs)
      this.silentSpans.end(toMs)
      this.quietSinceMs = Math.max(this.quietSinceMs, toMs)
      this.readUntilMs = toMs
      this.publish({ ...this.spokenState, reading: { ...reading, toMs } })
    }
    playback.ended.resolve()
  }

  /** Stops the sentence that is being prepared or read. Those that wait stay. */
  private interrupt(): void {
    this.work?.abort()
    this.work = undefined
    this.endWait()
    if (!this.playback) return
    if (this.windowId) application.get('IpcApiService').send(this.windowId, 'ai.interpretation.spoken.requested', null)
    this.endPlayback()
  }

  /** Stops everything. Nothing that waited is read later. */
  private silence(): void {
    this.queue.clear()
    this.interrupt()
  }

  private loseAnswer(): void {
    logger.warn('The caption window did not finish a reading')
    this.silence()
    this.unanswered = true
    this.setProblem({ reason: 'not-played' })
  }

  private loseWindow(): void {
    this.windowId = undefined
    this.output = undefined
    this.unanswered = false
    this.silence()
    this.setProblem(undefined)
  }

  private changeVoices(voices: InterpretationVoices): void {
    this.voices.clear()
    this.queue.keep(({ language }) => voices[language] !== null)
    // A sentence that is being read goes on with its voice; one that is being prepared takes the new one.
    if (this.playback && voices[this.playback.language] !== null) return
    this.interrupt()
    this.advance()
  }

  private choices(): InterpretationVoices {
    return application.get('PreferenceService').get(VOICES_KEY)
  }

  private isEnabled(): boolean {
    return application.get('PreferenceService').get(ENABLED_KEY)
  }

  private isListening(): boolean {
    return this.session.phase === 'running' || this.session.phase === 'reconnecting'
  }

  private elapsed(sessionId: string): number {
    return application.get('InterpretationSessionService').getClock(sessionId)?.elapsedMs ?? 0
  }

  /** Problems that stay until someone changes something, unlike one with a single sentence. */
  private lastingProblem(): SpokenTranslationProblem | undefined {
    const ended = ENDED_PHASES.includes(this.session.phase)
    if (!ended && this.isEnabled() && this.rule() === 'do-not-read') {
      return { reason: 'hears-own-sound' }
    }
    return this.output === null ? { reason: 'output-unavailable' } : undefined
  }

  private setProblem(problem: SpokenTranslationProblem | undefined): void {
    const { problem: previous, ...state } = this.spokenState
    if (problem || previous) this.publish({ ...state, ...(problem && { problem }) })
  }

  private publish({ hearsRoomAndCall: _, ...state }: SpokenTranslationState): void {
    this.spokenState = { ...state, ...(this.hearsRoomAndCall() && { hearsRoomAndCall: true }) }
    application.get('IpcApiService').broadcast('ai.interpretation.spoken.state_changed', this.spokenState)
  }
}
