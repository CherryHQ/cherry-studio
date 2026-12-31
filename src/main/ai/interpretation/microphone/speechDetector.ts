import type { InterpretationListeningState } from '@shared/ai/interpretation'

export const DEFAULT_SPEECH_THRESHOLD = 0.2
const NO_SIGNAL_LEVEL = 1e-5
const NOISE_LEVEL = 0.05

export interface SpeechDetectorEvent {
  readonly type: 'speech-start' | 'speech-end'
}

export interface SpeechDetectorOutput {
  readonly events: readonly SpeechDetectorEvent[]
  readonly level: number
}

/** Plug-in boundary for the shared main-process speech detector. */
export interface SpeechDetector {
  process(samples: Float32Array): SpeechDetectorOutput
  reset(): void
}

export type SpeechDetectorFactory = (options: {
  readonly threshold: number
  readonly sampleRate: number
}) => SpeechDetector

export function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0
  let sumSq = 0
  for (let i = 0; i < samples.length; i++) sumSq += samples[i] * samples[i]
  return Math.sqrt(sumSq / samples.length)
}

/** Turns speech detector events and levels into the session's listening state. */
export class ListeningStateTracker {
  private speaking = false

  update(output: SpeechDetectorOutput, rawSamples: Float32Array): InterpretationListeningState {
    for (const event of output.events) {
      this.speaking = event.type === 'speech-start'
    }
    if (this.speaking) return 'speech'
    const rawRms = computeRms(rawSamples)
    if (rawRms <= NO_SIGNAL_LEVEL && output.level <= NO_SIGNAL_LEVEL) return 'no-signal'
    if (output.level >= NOISE_LEVEL) return 'noise'
    return 'silence'
  }

  reset(): void {
    this.speaking = false
  }
}
