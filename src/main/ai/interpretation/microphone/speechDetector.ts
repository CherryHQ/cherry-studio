import type { InterpretationListeningState } from '@shared/ai/interpretation'
import type { SpeechPcmChunk } from '@shared/ai/voice'

/** -100 dBFS. Even a quiet room is louder in an open microphone. */
const NO_SIGNAL_LEVEL = 1e-5
/** About -50 dBFS, above the hum of a quiet room. */
export const NOISE_LEVEL = 0.003

/**
 * Connection for the shared speech detector of the main process. Whoever creates it chooses its threshold.
 * It only listens along: the engine gets the same audio, silence included.
 */
export interface SpeechDetector {
  readonly reading: { readonly speaking: boolean }
  /** `startFrame` counts session frames. It jumps after a gap or a pause, and detection starts over there. */
  push(chunk: SpeechPcmChunk): void
}

export function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0
  let sumSq = 0
  for (let i = 0; i < samples.length; i++) sumSq += samples[i] * samples[i]
  return Math.sqrt(sumSq / samples.length)
}

/** What windows get as the level, from 0 to 1. */
export const meterLevel = (rms: number): number => Math.min(1, rms * 4)

/** `level` is the RMS before gain, because gain also lifts the hum of the room between two sentences. */
export function listeningState(speaking: boolean, level: number): InterpretationListeningState {
  if (speaking) return 'speech'
  if (level <= NO_SIGNAL_LEVEL) return 'no-signal'
  return level >= NOISE_LEVEL ? 'noise' : 'silence'
}
