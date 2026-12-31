import { application } from '@application'
import { loggerService } from '@logger'
import { createVoiceActivityDetector } from '@main/ai/voice/VoiceActivityDetector'
import { BaseService, DependsOn, type Disposable, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import type { InterpretationSessionState } from '@shared/ai/interpretation'
import type { InterpretationMicrophoneSensitivity } from '@shared/data/preference/preferenceTypes'

const logger = loggerService.withContext('InterpretationSpeechDetectionService')

const SENSITIVITY_KEY = 'feature.interpretation.microphone.sensitivity'

/**
 * Speech probability at which speech begins, and below which it ends. Without an end threshold, the detector's own
 * default applies. `sensitive` suits people who sit far from the microphone.
 */
export const SPEECH_THRESHOLDS: Record<
  InterpretationMicrophoneSensitivity,
  { readonly threshold: number; readonly endThreshold?: number }
> = {
  // The default would be 0.05, which noise in a pause rarely falls below.
  sensitive: { threshold: 0.2, endThreshold: 0.15 },
  medium: { threshold: 0.5 },
  'noise-resistant': { threshold: 0.7 }
}

/** Gives every session a speech detector of its own. A session without one only lacks the listening state. */
@Injectable('InterpretationSpeechDetectionService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['InterpretationSessionService', 'InterpretationMicrophoneService', 'PreferenceService'])
export class InterpretationSpeechDetectionService extends BaseService {
  private inSession = false
  private connection?: Disposable
  /** Only the latest attempt may connect, because loading the model takes time. */
  private attempt = 0

  protected override onInit(): void {
    this.registerDisposable(
      application.get('InterpretationSessionService').onStateChanged((state) => this.followSession(state))
    )
    this.registerDisposable(
      application.get('PreferenceService').subscribeChange(SENSITIVITY_KEY, () => {
        if (this.inSession) void this.connect()
      })
    )
  }

  protected override onStop(): void {
    this.disconnect()
  }

  private followSession({ phase }: InterpretationSessionState): void {
    if (phase === 'starting') {
      this.disconnect()
      this.inSession = true
      void this.connect()
    } else if (phase === 'stopped' || phase === 'failed') {
      this.disconnect()
    }
  }

  /** The detector in use keeps working until the new one is ready. */
  private async connect(): Promise<void> {
    const attempt = ++this.attempt
    const thresholds = SPEECH_THRESHOLDS[application.get('PreferenceService').get(SENSITIVITY_KEY)]
    try {
      const detector = await createVoiceActivityDetector(thresholds)
      if (attempt !== this.attempt) return
      this.connection = application.get('InterpretationMicrophoneService').connectSpeechDetector(detector)
    } catch (error) {
      logger.error('The speech detector is not available', error as Error)
    }
  }

  private disconnect(): void {
    this.attempt++
    this.inSession = false
    this.connection?.dispose()
    this.connection = undefined
  }
}
