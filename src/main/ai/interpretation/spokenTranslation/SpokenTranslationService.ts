import { randomUUID } from 'node:crypto'

import { application } from '@application'
import { loggerService } from '@logger'
import { startSpeech } from '@main/ai/voice/execution'
import { VoiceRuntimeError } from '@main/ai/voice/VoiceRuntimeError'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { WindowType } from '@main/core/window/types'
import type {
  CaptionSegment,
  InterpretationSessionEvent,
  InterpretationSessionState,
  SpokenTranslationProblem,
  SpokenTranslationState
} from '@shared/ai/interpretation'
import { MAX_SPEECH_SPEED, MIN_SPEECH_SPEED } from '@shared/ai/localVoice'
import { SpeechInputKind, SpeechOutputKind } from '@shared/ai/voice'
import type { InterpretationVoices } from '@shared/data/preference/preferenceTypes'
import type { InputFor } from '@shared/ipc/types'

import { ReadingQueue, type WaitingSentence } from './ReadingQueue'
import { resolveSpokenVoice, type SpokenVoice } from './spokenVoices'
import { wavDurationMs } from './wavDuration'

const logger = loggerService.withContext('SpokenTranslationService')

/** The echo of a room and the delay of an output. */
const ECHO_MS = 500
/** How long the window may take beyond the length of the sound. */
const ANSWER_TIMEOUT_MS = 3_000
const ENABLED_KEY = 'feature.interpretation.spoken.enabled'
const VOICES_KEY = 'feature.interpretation.spoken.voices'
const SPEED_KEY = 'feature.interpretation.spoken.speed'
const CATCH_UP_KEY = 'feature.interpretation.spoken.catch_up'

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
@DependsOn(['InterpretationSessionService', 'WindowManager'])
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
  private spokenState: SpokenTranslationState = {}

  protected override onInit(): void {
    const preferences = application.get('PreferenceService')
    this.registerDisposable(
      application.get('InterpretationSessionService').onSessionEvent((event) => this.followSession(event))
    )
    this.registerDisposable(
      application.get('WindowManager').onWindowDestroyedByType(WindowType.InterpretationCaption, ({ id }) => {
        if (id === this.windowId) this.loseWindow()
      })
    )
    this.registerDisposable(
      preferences.subscribeChange(ENABLED_KEY, (enabled) => {
        if (enabled) return
        this.silence()
        this.setProblem(this.outputProblem())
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
      this.setProblem(this.outputProblem())
      this.advance()
      return
    }
    if (senderId !== this.windowId || input.readingId !== this.playback?.readingId) return
    if (input.type === 'failed') this.setProblem({ reason: 'not-played' })
    this.endPlayback()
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
      this.unanswered = false
      const problem = this.outputProblem()
      this.publish(problem ? { problem } : {})
    }
    if (!this.isListening(event.state)) this.silence()
  }

  private take({ id, startMs, source, translation }: CaptionSegment): void {
    if (this.finished.has(id)) return
    this.finished.add(id)
    const text = translation.settled.trim()
    const language = translation.lang
    // Speech that was not translated comes as its own translation.
    if (!text || language === source.lang || this.choices()[language] === null) return
    const { session } = this
    if (!this.isListening(session) || !this.output || this.unanswered || !this.isEnabled()) return
    if (!session.directions.some(({ source: from, target }) => from === source.lang && target === language)) return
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
    const preferences = application.get('PreferenceService')
    while (this.work === work) {
      const next = this.queue.next(Date.now(), preferences.get(CATCH_UP_KEY))
      if (!next) {
        this.work = undefined
        return
      }
      const { sentence, speedUp } = next
      const sound = await this.synthesize(sentence, speedUp, work.signal)
      if (this.work !== work) return
      if (sound && this.queue.next(Date.now(), preferences.get(CATCH_UP_KEY))?.sentence !== sentence) continue
      this.queue.keep((waiting) => waiting !== sentence)
      if (sound) await this.play(sentence, sound)
    }
  }

  /** Resolves without a sound when the sentence cannot be read. The problem is then in the state. */
  private async synthesize(
    { language, text }: WaitingSentence,
    speedUp: number,
    signal: AbortSignal
  ): Promise<Sound | undefined> {
    try {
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
    } catch (error) {
      if (signal.aborted) return undefined
      this.voices.delete(language)
      const reason = error instanceof VoiceRuntimeError ? error.reason : 'operation_failed'
      logger.warn('A translation could not be turned into sound', { language, reason })
      const missing = ['voice_unavailable', 'model_required', 'unsupported'].includes(reason)
      this.setProblem({ reason: missing ? 'voice-unavailable' : 'voice-failed', language })
      return undefined
    }
  }

  /** Resolves when the sound has ended, for whatever reason. */
  private play({ segmentId, language }: WaitingSentence, { audio, durationMs }: Sound): Promise<void> {
    if (this.session.phase === 'idle' || !this.windowId) return Promise.resolve()
    const { sessionId } = this.session
    const readingId = randomUUID()
    const ended = Promise.withResolvers<void>()
    const timer = setTimeout(() => this.loseAnswer(), durationMs + ANSWER_TIMEOUT_MS)
    this.playback = { readingId, language, timer, ended }
    // Before the sound, so that whoever captures can be ready for it.
    const { problem } = this.spokenState
    const unsolved = problem && 'language' in problem && problem.language !== language
    this.publish({
      reading: { sessionId, segmentId, fromMs: this.elapsed(sessionId) },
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
      this.publish({ ...this.spokenState, reading: { ...reading, toMs } })
    }
    playback.ended.resolve()
  }

  /** Stops the sentence that is being prepared or read. Those that wait stay. */
  private interrupt(): void {
    this.work?.abort()
    this.work = undefined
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
    if (this.playback && voices[this.playback.language] === null) {
      this.interrupt()
      this.advance()
    }
  }

  private choices(): InterpretationVoices {
    return application.get('PreferenceService').get(VOICES_KEY)
  }

  private isEnabled(): boolean {
    return application.get('PreferenceService').get(ENABLED_KEY)
  }

  private isListening(
    session: InterpretationSessionState
  ): session is InterpretationSessionState & { phase: 'running' | 'reconnecting' } {
    return session.phase === 'running' || session.phase === 'reconnecting'
  }

  private elapsed(sessionId: string): number {
    return application.get('InterpretationSessionService').getClock(sessionId)?.elapsedMs ?? 0
  }

  private outputProblem(): SpokenTranslationProblem | undefined {
    return this.output === null ? { reason: 'output-unavailable' } : undefined
  }

  private setProblem(problem: SpokenTranslationProblem | undefined): void {
    if (!problem && !this.spokenState.problem) return
    const { reading } = this.spokenState
    this.publish({ ...(reading && { reading }), ...(problem && { problem }) })
  }

  private publish(state: SpokenTranslationState): void {
    this.spokenState = state
    application.get('IpcApiService').broadcast('ai.interpretation.spoken.state_changed', state)
  }
}
