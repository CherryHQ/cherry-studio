import { application } from '@application'
import { loggerService } from '@logger'
import { BaseService, DependsOn, Emitter, type Event, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import type { InterpretationPhase } from '@shared/ai/interpretation'
import type {
  InterpretationMinutes,
  MinutesOptions,
  MinutesReceiver,
  MinutesRunState,
  MinutesTranscript
} from '@shared/ai/interpretationMinutes'

import { TranscriptReadError } from '../transcripts/TranscriptReadError'
import { prepareMeeting } from './meeting'
import { minutesModel } from './minutesModel'
import { resolveReceiver, type ResolvedReceiver } from './minutesReceiver'
import { MinutesRefusedError } from './MinutesRefusedError'
import { MinutesStore } from './MinutesStore'
import { type MeetingPart, writeMinutes } from './writeMinutes'

const logger = loggerService.withContext('InterpretationMinutesService')

/** In sentences. Shorter ones are quicker to read than their minutes. */
const SHORTEST_MEETING = 4
const ENDED: readonly InterpretationPhase[] = ['stopped', 'failed']
const AUTOMATIC_OPTIONS: MinutesOptions = { template: 'general', language: null }

interface ReceiverAgreement {
  /** The one that the person was shown. */
  readonly receiverId: string
  /** The person agrees now that this service gets the text. Later runs do not need it again. */
  readonly confirm?: boolean
}

export interface StartMinutes extends ReceiverAgreement {
  readonly sessionId: string
  readonly options: MinutesOptions
  /** The person wants minutes although hardly anything was said. */
  readonly allowShort?: boolean
}

type Run = {
  readonly transcript: MinutesTranscript
  readonly options: MinutesOptions
  readonly receiver: MinutesReceiver
  readonly controller: AbortController
  /** What is finished, for another try. */
  parts?: readonly MeetingPart[]
}

/**
 * Writes the minutes of a session that has ended, one run at a time, and keeps them as long as its transcript. It
 * alone decides whether text may leave: only to the receiver that the person was shown and has agreed to.
 */
@Injectable('InterpretationMinutesService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['InterpretationSessionService', 'InterpretationTranscriptService', 'AiService'])
export class InterpretationMinutesService extends BaseService {
  private run?: Run
  /** Between the request for a run and its beginning. */
  private preparing = false
  private runState: MinutesRunState = { phase: 'idle' }
  private readonly _onStateChanged = new Emitter<MinutesRunState>()
  readonly onStateChanged: Event<MinutesRunState> = this._onStateChanged.event
  private readonly store = new MinutesStore((sessionId) =>
    application.get('InterpretationTranscriptService').directoryOf(sessionId)
  )

  protected override onInit(): void {
    this.registerDisposable(
      application.get('InterpretationSessionService').onStateChanged((state) => {
        if (state.phase === 'stopped' || state.phase === 'failed') void this.startAutomatically(state.sessionId)
      })
    )
    this.registerDisposable(
      application.get('InterpretationTranscriptService').onDeleted((sessionIds) => {
        if (this.runState.phase !== 'idle' && sessionIds.includes(this.runState.sessionId)) this.discard()
        void this.store.forget(sessionIds)
      })
    )
    // Kept transcripts stay then, and nobody would see that a request still runs.
    this.registerDisposable(
      application.get('PreferenceService').subscribeChange('feature.interpretation.enabled', (enabled) => {
        if (!enabled) this.discard()
      })
    )
    this.registerDisposable(
      application.get('CacheService').subscribeSharedChange('interpretation.transcript.result', (result) => {
        if (result && !result.problem) void this.store.storeRest()
      })
    )
  }

  protected override async onStop(): Promise<void> {
    this.discard()
    await this.store.settled()
  }

  protected override onDestroy(): void {
    this._onStateChanged.dispose()
  }

  /** Who would get the text now. Rejects if no model is set up that can write minutes. */
  getReceiver(): MinutesReceiver {
    return resolveReceiver().receiver
  }

  getState(): MinutesRunState {
    return this.runState
  }

  /**
   * Undefined if none were written. `stored` is false while they are only in memory. Rejects with an
   * `UnreadableMinutesError`.
   */
  readMinutes(sessionId: string): ReturnType<MinutesStore['read']> {
    return this.store.read(sessionId)
  }

  /** Rejects with a `MinutesRefusedError` if the run does not begin. Afterwards every outcome is a state. */
  async start({ sessionId, options, allowShort, ...agreement }: StartMinutes): Promise<MinutesRunState> {
    this.assertFree()
    this.preparing = true
    const transcript = await this.readTranscript(sessionId).finally(() => (this.preparing = false))
    // The plugin may have been switched off in the meantime.
    this.assertFree()
    const { length } = prepareMeeting(transcript).sentences
    if (!length) throw new MinutesRefusedError('transcript_empty')
    if (length < SHORTEST_MEETING && !allowShort) throw new MinutesRefusedError('transcript_short')
    return this.launch(this.agreedReceiver(agreement), transcript, options)
  }

  /**
   * Continues the run that failed or was cancelled, and sends only what is missing. Another receiver writes all of
   * it again, so that minutes always come from one model.
   */
  retry(agreement: ReceiverAgreement): MinutesRunState {
    this.assertFree()
    const { run } = this
    if (!run) throw new MinutesRefusedError('invalid_request')
    const receiver = this.agreedReceiver(agreement)
    const parts = receiver.receiver.id === run.receiver.id ? run.parts : undefined
    return this.launch(receiver, run.transcript, run.options, parts)
  }

  /** Keeps what is finished. Does nothing if no run is active. */
  cancel(): void {
    if (this.isActive()) this.run?.controller.abort()
  }

  private isActive(): boolean {
    return this.runState.phase === 'writing' || this.runState.phase === 'merging'
  }

  private assertFree(): void {
    if (!application.get('PreferenceService').get('feature.interpretation.enabled'))
      throw new MinutesRefusedError('plugin_disabled')
    if (this.preparing || this.isActive()) throw new MinutesRefusedError('busy')
  }

  private agreedReceiver({ receiverId, confirm }: ReceiverAgreement): ResolvedReceiver {
    const resolved = resolveReceiver()
    if (resolved.receiver.id !== receiverId) throw new MinutesRefusedError('receiver_changed')
    if (resolved.receiver.confirmed) return resolved
    if (!confirm || resolved.consent === undefined) throw new MinutesRefusedError('receiver_unconfirmed')
    void this.rememberConsent(resolved.consent)
    return { ...resolved, receiver: { ...resolved.receiver, confirmed: true } }
  }

  /** If it cannot be saved, the next run asks again. */
  private async rememberConsent(consent: string): Promise<void> {
    const preferences = application.get('PreferenceService')
    const confirmed = preferences.get('feature.interpretation.minutes.confirmed_receivers')
    try {
      await preferences.set('feature.interpretation.minutes.confirmed_receivers', [...confirmed, consent])
    } catch (error) {
      logger.warn('The confirmation of a receiver was not saved', error as Error)
    }
  }

  /** From memory if the text is still there, because it may not be kept. */
  private async readTranscript(sessionId: string): Promise<MinutesTranscript> {
    const { state, segments, gaps } = application.get('InterpretationSessionService').getSnapshot()
    const isLast = state.phase !== 'idle' && state.sessionId === sessionId
    if (isLast && !ENDED.includes(state.phase)) throw new MinutesRefusedError('session_active')
    if (isLast && segments.length) return { sessionId, segments, gaps }
    try {
      const transcript = await application.get('InterpretationTranscriptService').read(sessionId)
      return { sessionId, segments: transcript.segments, gaps: transcript.gaps }
    } catch (error) {
      if (!(error instanceof TranscriptReadError)) throw error
      const nothingSaid = isLast && error.reason === 'transcript_not_found'
      throw new MinutesRefusedError(nothingSaid ? 'transcript_empty' : error.reason)
    }
  }

  /** Sends nothing unless the person turned it on and has agreed to this receiver before. */
  private async startAutomatically(sessionId: string): Promise<void> {
    const preferences = application.get('PreferenceService')
    if (!preferences.get('feature.interpretation.minutes.auto')) return
    try {
      const receiver = this.getReceiver()
      if (!receiver.confirmed) {
        logger.info('Automatic minutes were turned off, because nobody agreed to this receiver')
        await preferences.set('feature.interpretation.minutes.auto', false)
        return
      }
      await this.start({ sessionId, options: AUTOMATIC_OPTIONS, receiverId: receiver.id })
    } catch (error) {
      if (error instanceof MinutesRefusedError) logger.info('No automatic minutes', { reason: error.reason })
      else logger.warn('Automatic minutes failed to start', error as Error)
    }
  }

  private launch(
    receiver: ResolvedReceiver,
    transcript: MinutesTranscript,
    options: MinutesOptions,
    parts?: readonly MeetingPart[]
  ): MinutesRunState {
    const run: Run = { transcript, options, receiver: receiver.receiver, controller: new AbortController(), parts }
    this.run = run
    this.publish(run, { phase: 'writing', part: 1, parts: parts?.length ?? 1 })
    void this.write(run, receiver)
    return this.runState
  }

  private async write(run: Run, receiver: ResolvedReceiver): Promise<void> {
    const { transcript, options, controller, parts } = run
    try {
      const { minutes, failure, ...result } = await writeMinutes({
        ...(await minutesModel(receiver)),
        transcript,
        options,
        parts,
        signal: controller.signal,
        onProgress: ({ step, ...progress }) => this.publish(run, { phase: step, ...progress })
      })
      run.parts = result.parts
      logger.info('Minutes ended', { parts: result.parts.length, failure, dropped: minutes?.dropped.length })
      if (failure === 'cancelled') this.publish(run, { phase: 'cancelled', minutes })
      else if (failure || !minutes) this.publish(run, { phase: 'failed', reason: failure ?? 'model_failed', minutes })
      else this.finish(run, minutes)
    } catch (error) {
      // Errors of a request can hold its text, so only the name is logged.
      logger.error('Minutes stopped unexpectedly', { name: error instanceof Error ? error.name : typeof error })
      this.publish(run, { phase: 'failed', reason: 'model_failed' })
    }
  }

  private finish(run: Run, minutes: InterpretationMinutes): void {
    if (this.run !== run) return
    const { modelName, serviceName, place } = run.receiver
    void this.store.add(minutes.sessionId, {
      minutes,
      options: run.options,
      writer: { modelName, serviceName, place },
      writtenAt: Date.now()
    })
    this.publish(run, { phase: 'done' })
    this.run = undefined
  }

  /** Aborts an active run and forgets what it has not finished. */
  private discard(): void {
    if (this.runState.phase === 'idle') return
    this.run?.controller.abort()
    this.run = undefined
    this.runState = { phase: 'idle' }
    this._onStateChanged.fire(this.runState)
  }

  /** A run that was discarded or replaced has nothing more to say. */
  private publish(run: Run, outcome: RunOutcome): void {
    if (this.run !== run) return
    const { transcript, options, receiver } = run
    this.runState = { sessionId: transcript.sessionId, options, receiver, ...outcome }
    this._onStateChanged.fire(this.runState)
  }
}

type RunOutcome = MinutesRunState extends infer State
  ? State extends { readonly sessionId: string }
    ? Omit<State, 'sessionId' | 'options' | 'receiver'>
    : never
  : never
