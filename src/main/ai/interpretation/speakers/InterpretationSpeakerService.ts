import { application } from '@application'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import type { InterpretationSessionState } from '@shared/ai/interpretation'
import { DEFAULT_LOCAL_MODEL_BUNDLE_BY_TASK } from '@shared/data/presets/localModel'

import { SpeakerRun } from './SpeakerRun'

const SPEAKER_MODEL = DEFAULT_LOCAL_MODEL_BUNDLE_BY_TASK.diarization
const SWITCH = 'feature.interpretation.speakers.enabled'

/**
 * Numbers the voices of a session when its engine does not, if somebody switched that on and the speaker model is
 * installed. Captions and audio capture run independently of the speaker model.
 */
@Injectable('InterpretationSpeakerService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['InterpretationSessionService', 'DiarizationInferenceService', 'LocalModelService'])
export class InterpretationSpeakerService extends BaseService {
  private run?: SpeakerRun

  protected override onInit(): void {
    const sessions = application.get('InterpretationSessionService')
    this.registerDisposable(sessions.onStateChanged((state) => this.follow(state)))
    this.registerDisposable(sessions.onAudio((chunk) => this.run?.write(chunk)))
    this.registerDisposable(
      sessions.onSessionEvent((event) => {
        if (event.type === 'segment') this.run?.caption(event.segment)
      })
    )
    this.registerDisposable(
      application.get('PreferenceService').subscribeChange(SWITCH, (enabled) => {
        // Switched on again, it waits for the next session: the voices heard so far are forgotten.
        if (!enabled) void this.run?.end()
      })
    )
  }

  protected override async onStop(): Promise<void> {
    const { run } = this
    this.run = undefined
    await run?.end()
  }

  private follow(state: InterpretationSessionState): void {
    switch (state.phase) {
      case 'starting':
        this.run = application
          .get('InterpretationSessionService')
          .attachSpeakers(state.sessionId, () => this.listen(state.sessionId))
        return
      case 'paused':
        void this.run?.settle()
        return
      case 'stopped':
      case 'failed':
        this.run = undefined
    }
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
