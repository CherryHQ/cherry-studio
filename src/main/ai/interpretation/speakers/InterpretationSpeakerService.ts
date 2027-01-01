import { application } from '@application'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import type { InterpretationSessionState } from '@shared/ai/interpretation'
import { DEFAULT_LOCAL_MODEL_BUNDLE_BY_TASK } from '@shared/data/presets/localModel'

import { SpeakerRun } from './SpeakerRun'

const SPEAKER_MODEL = DEFAULT_LOCAL_MODEL_BUNDLE_BY_TASK.diarization
const SWITCH = 'feature.interpretation.speakers.enabled'

/**
 * Numbers the voices of a session when its engine does not, if somebody switched that on and the speaker model is
 * installed. It only adds labels: a session neither waits for it nor ends because of it.
 */
@Injectable('InterpretationSpeakerService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['InterpretationSessionService', 'DiarizationInferenceService', 'LocalModelService'])
export class InterpretationSpeakerService extends BaseService {
  private run?: SpeakerRun
  /** The session of the run. */
  private sessionId?: string

  protected override onInit(): void {
    const sessions = application.get('InterpretationSessionService')
    this.registerDisposable(sessions.onStateChanged((state) => this.follow(state)))
    this.registerDisposable(sessions.onAudio((chunk) => this.run?.write(chunk)))
    this.registerDisposable(sessions.onCaption((segment) => this.run?.caption(segment)))
    this.registerDisposable(
      application.get('PreferenceService').subscribeChange(SWITCH, (enabled) => {
        // Switched on again, it waits for the next session: the voices heard so far are forgotten.
        if (!enabled) this.run?.end()
      })
    )
  }

  protected override onStop(): void {
    this.run?.end()
    this.run = undefined
  }

  /**
   * Resolves when no more labels follow for a session. That is at most five seconds after its end, and at once if
   * nobody tells its speakers apart here.
   */
  async whenLabelled(sessionId: string): Promise<void> {
    if (this.sessionId === sessionId) await this.run?.ended
  }

  private follow(state: InterpretationSessionState): void {
    switch (state.phase) {
      case 'starting':
        this.run?.end()
        this.run = this.listen(state.sessionId)
        this.sessionId = state.sessionId
        return
      case 'paused':
      case 'stopping':
        this.run?.settle()
        return
      case 'stopped':
      case 'failed':
        void this.finish()
    }
  }

  private async finish(): Promise<void> {
    const { run } = this
    await run?.finish()
    if (this.run === run) this.run = undefined
  }

  private listen(sessionId: string): SpeakerRun | undefined {
    const sessions = application.get('InterpretationSessionService')
    if (sessions.labelsSpeakers || !application.get('PreferenceService').get(SWITCH)) return undefined
    if (!application.get('LocalModelService').isModelReady(SPEAKER_MODEL)) return undefined
    return new SpeakerRun(
      (signal) => application.get('DiarizationInferenceService').openVoiceStream(SPEAKER_MODEL, signal),
      {
        label: (segmentId, speakerId) => sessions.labelSpeaker(sessionId, segmentId, speakerId),
        turn: (atMs) => sessions.reportTurn(sessionId, atMs)
      }
    )
  }
}
