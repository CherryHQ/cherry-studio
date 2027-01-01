import { randomUUID } from 'node:crypto'

import { application } from '@application'
import { loggerService } from '@logger'
import { createVoiceActivityDetector } from '@main/ai/voice/VoiceActivityDetector'
import { BaseService, DependsOn, type Disposable, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import type { InterpretationListeningState, InterpretationMicrophoneTestSound } from '@shared/ai/interpretation'
import type { SpeechPcmChunk } from '@shared/ai/voice'
import type { InputFor } from '@shared/ipc/types'

import { InterpretationRuntimeError } from '../InterpretationRuntimeError'
import { AutomaticGain } from './AutomaticGain'
import { SPEECH_THRESHOLDS } from './InterpretationSpeechDetectionService'
import { computeRms, listeningState, meterLevel, type SpeechDetector } from './speechDetector'

const logger = loggerService.withContext('InterpretationMicrophoneTestService')

/** A page that is gone must not keep audio from everyone else, but a wireless headset can take long to open. */
const QUIET_TIMEOUT_MS = 15_000
const AUTO_GAIN_KEY = 'feature.interpretation.microphone.auto_gain'
const SENSITIVITY_KEY = 'feature.interpretation.microphone.sensitivity'

type MicrophoneTest = {
  readonly testId: string
  readonly windowId: string
  readonly reservation: Disposable
  readonly gain: AutomaticGain
  detector?: SpeechDetector
  timer?: ReturnType<typeof setTimeout>
}

/**
 * Shows what a session would make of the microphone, without a session: the same gain and the same detector. One window
 * at a time captures and gets the answers. Audio is neither stored nor sent anywhere.
 */
@Injectable('InterpretationMicrophoneTestService')
@ServicePhase(Phase.WhenReady)
@DependsOn([
  'InterpretationMicrophoneService',
  'PowerService',
  'PreferenceService',
  'VoiceSessionService',
  'WindowManager'
])
export class InterpretationMicrophoneTestService extends BaseService {
  private test?: MicrophoneTest
  /** Counts the moments at which no test may go on, also one that is only beginning. */
  private interruptions = 0

  protected override onInit(): void {
    const power = application.get('PowerService')
    this.registerDisposable(power.onLockScreen(() => this.interrupt()))
    this.registerDisposable(power.onSuspend(() => this.interrupt()))
    this.registerDisposable(
      application.get('PreferenceService').subscribeChange(SENSITIVITY_KEY, () => {
        if (this.test) void this.loadDetector(this.test)
      })
    )
  }

  protected override onStop(): void {
    this.interrupt()
  }

  /** Asks for permission if the system has not yet, and lets the calling window open the microphone. */
  async begin(senderId: string | null): Promise<{ testId: string }> {
    const window = senderId ? application.get('WindowManager').getWindow(senderId) : undefined
    if (!senderId || !window || window.isDestroyed()) throw new InterpretationRuntimeError('invalid_request')
    const { interruptions } = this
    await application.get('InterpretationMicrophoneService').askForMicrophone()

    const voice = application.get('VoiceSessionService')
    const reservation = await voice.reserveAudio().catch(() => {
      throw new InterpretationRuntimeError('busy')
    })
    if (interruptions !== this.interruptions || window.isDestroyed()) {
      reservation.dispose()
      throw new InterpretationRuntimeError('service_stopped')
    }
    // Ends with the reservation.
    voice.grantReservedMicrophone(window.webContents)
    const test: MicrophoneTest = { testId: randomUUID(), windowId: senderId, reservation, gain: new AutomaticGain() }
    this.test = test
    window.once('closed', () => this.end(test))
    this.endWhenQuiet(test)
    await this.loadDetector(test)
    return { testId: test.testId }
  }

  /** Null when the test is over and the microphone has to be closed. */
  write(
    senderId: string | null,
    { testId, startFrame, samples }: InputFor<'ai.interpretation.microphone.write_test'>
  ): InterpretationMicrophoneTestSound | null {
    const test = this.find(senderId, testId)
    if (!test) return null
    this.endWhenQuiet(test)
    const level = computeRms(samples)
    const autoGain = application.get('PreferenceService').get(AUTO_GAIN_KEY)
    const listening = this.hear(test, { startFrame, samples: autoGain ? test.gain.process(samples) : samples }, level)
    return { level: meterLevel(level), ...(listening && { listening }) }
  }

  finish(senderId: string | null, { testId }: InputFor<'ai.interpretation.microphone.finish_test'>): void {
    const test = this.find(senderId, testId)
    if (test) this.end(test)
  }

  private hear(test: MicrophoneTest, chunk: SpeechPcmChunk, level: number): InterpretationListeningState | undefined {
    if (!test.detector) return undefined
    try {
      test.detector.push(chunk)
      return listeningState(test.detector.reading.speaking, level)
    } catch (error) {
      logger.error('Speech detection failed and is off', error as Error)
      test.detector = undefined
      return undefined
    }
  }

  /** The detector in use keeps working until the new one is ready. Without one, a test still shows the level. */
  private async loadDetector(test: MicrophoneTest): Promise<void> {
    const preferences = application.get('PreferenceService')
    const sensitivity = preferences.get(SENSITIVITY_KEY)
    try {
      const detector = await createVoiceActivityDetector(SPEECH_THRESHOLDS[sensitivity])
      // Loading takes time, and a later choice may have been ready sooner.
      if (sensitivity === preferences.get(SENSITIVITY_KEY)) test.detector = detector
    } catch (error) {
      logger.error('The speech detector is not available', error as Error)
    }
  }

  private find(senderId: string | null, testId: string): MicrophoneTest | undefined {
    return this.test?.testId === testId && this.test.windowId === senderId ? this.test : undefined
  }

  private endWhenQuiet(test: MicrophoneTest): void {
    clearTimeout(test.timer)
    test.timer = setTimeout(() => this.end(test), QUIET_TIMEOUT_MS)
  }

  private interrupt(): void {
    this.interruptions++
    if (this.test) this.end(this.test)
  }

  private end(test: MicrophoneTest): void {
    if (this.test !== test) return
    this.test = undefined
    clearTimeout(test.timer)
    test.reservation.dispose()
  }
}
