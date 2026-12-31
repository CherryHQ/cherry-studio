import { readFile } from 'node:fs/promises'

import { application } from '@application'
import type { SpeechPcmChunk } from '@shared/ai/voice'

import { SILERO_WINDOW_FRAMES, SileroVad } from './SileroVad'
import { VoiceRuntimeError } from './VoiceRuntimeError'

const FRAMES_PER_MS = 16
const SILENT_LEVEL_DB = -100
/** Upstream keeps speech open until the probability falls this far below the threshold. */
const END_MARGIN = 0.15

export interface VoiceActivityEvent {
  readonly type: 'speech-started' | 'speech-ended'
  /** When the voice began or stopped, not when it was confirmed. Same clock as `startFrame / 16`. */
  readonly atMs: number
}

export interface VoiceActivityReading {
  readonly speaking: boolean
  /** Audio time since voice was last heard, or since the start of the audio when none was. */
  readonly silenceMs: number
  /** Speech probability of the latest 32 ms, from 0 to 1. */
  readonly probability: number
  /** Level of the latest 32 ms in dBFS, at least -100. */
  readonly levelDb: number
}

export interface VoiceActivityDetectorOptions {
  /** Speech probability that counts as voice. Lower it for quiet or distant speakers. */
  readonly threshold?: number
  /**
   * Speech probability below which open speech counts as silence. Raise it when pauses do not close.
   * Above 0 and at most `threshold`; by default 0.15 below `threshold`, but at least 0.01.
   */
  readonly endThreshold?: number
  /** Shorter sounds do not start speech. */
  readonly minSpeechMs?: number
  /** Shorter pauses do not end speech. */
  readonly minSilenceMs?: number
  /** Called during `push` and `pause`. */
  readonly onEvent?: (event: VoiceActivityEvent) => void
}

export interface VoiceActivityDetector {
  readonly reading: VoiceActivityReading
  /** Takes 16 kHz mono audio in chunks of any size. A gap in `startFrame` ends open speech and starts over. */
  push(chunk: SpeechPcmChunk): void
  /** Ends open speech and ignores audio until `resume`. */
  pause(): void
  resume(): void
}

/**
 * Finds speech in live audio. Holds a fixed amount of memory and nothing that needs releasing.
 *
 * It keeps no audio, so look-back belongs to the caller. `speech-started` arrives about `minSpeechMs` after `atMs`; to
 * read from `atMs - lookBackMs`, buffer `lookBackMs`, `minSpeechMs` rounded up to a multiple of 32 ms (at least 32),
 * and one chunk.
 */
export async function createVoiceActivityDetector(
  options: VoiceActivityDetectorOptions = {}
): Promise<VoiceActivityDetector> {
  return new SileroActivityDetector(
    new SileroVad(await readFile(application.getPath('feature.voice.activity_model_file'))),
    options
  )
}

const IDLE: VoiceActivityReading = { speaking: false, silenceMs: 0, probability: 0, levelDb: SILENT_LEVEL_DB }

class SileroActivityDetector implements VoiceActivityDetector {
  reading = IDLE

  private readonly threshold: number
  private readonly endThreshold: number
  private readonly minSpeechFrames: number
  private readonly minSilenceFrames: number
  private readonly onEvent?: (event: VoiceActivityEvent) => void

  private readonly window = new Float32Array(SILERO_WINDOW_FRAMES)
  private filled = 0
  private paused = false
  private nextFrame?: number
  private speaking = false
  private voiced = false
  private voiceStart = 0
  private voiceEnd = 0

  constructor(
    private readonly model: SileroVad,
    {
      threshold = 0.5,
      endThreshold = Math.max(threshold - END_MARGIN, Math.min(threshold, 0.01)),
      minSpeechMs = 200,
      minSilenceMs = 500,
      onEvent
    }: VoiceActivityDetectorOptions
  ) {
    if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
      throw new RangeError('threshold must be in (0, 1]')
    }
    if (!Number.isFinite(endThreshold) || endThreshold <= 0 || endThreshold > threshold) {
      throw new RangeError('endThreshold must be in (0, threshold]')
    }
    if (!Number.isFinite(minSpeechMs) || minSpeechMs < 0) {
      throw new RangeError('minSpeechMs must be >= 0')
    }
    if (!Number.isFinite(minSilenceMs) || minSilenceMs < 0) {
      throw new RangeError('minSilenceMs must be >= 0')
    }
    this.threshold = threshold
    this.endThreshold = endThreshold
    this.minSpeechFrames = minSpeechMs * FRAMES_PER_MS
    this.minSilenceFrames = minSilenceMs * FRAMES_PER_MS
    this.onEvent = onEvent
  }

  push({ startFrame, samples }: SpeechPcmChunk): void {
    if (this.paused || !samples.length) return
    // One bad sample would stay in the network's memory and silence the detector for good.
    if (!Number.isSafeInteger(startFrame) || startFrame < 0 || !samples.every(Number.isFinite)) {
      throw new VoiceRuntimeError('invalid_audio')
    }
    if (startFrame !== this.nextFrame) {
      this.interrupt()
      if (this.paused) return
      this.voiceEnd = startFrame
    }
    for (let offset = 0; offset < samples.length && !this.paused;) {
      if (this.nextFrame === undefined) this.voiceEnd = startFrame + offset
      const part = samples.subarray(offset, offset + SILERO_WINDOW_FRAMES - this.filled)
      this.window.set(part, this.filled)
      this.filled += part.length
      offset += part.length
      this.nextFrame = startFrame + offset
      if (this.filled === SILERO_WINDOW_FRAMES) {
        this.filled = 0
        this.analyse(startFrame + offset)
      }
    }
  }

  pause(): void {
    this.paused = true
    this.interrupt()
  }

  resume(): void {
    this.paused = false
  }

  private interrupt(): void {
    const wasSpeaking = this.speaking
    this.speaking = false
    this.voiced = false
    this.filled = 0
    this.nextFrame = undefined
    this.model.reset()
    this.reading = IDLE
    if (wasSpeaking) this.emit('speech-ended', this.voiceEnd)
  }

  private analyse(endFrame: number): void {
    const probability = this.model.process(this.window)
    const voiced = probability >= (this.voiced ? this.endThreshold : this.threshold)
    if (voiced) {
      if (!this.voiced) this.voiceStart = endFrame - SILERO_WINDOW_FRAMES
      this.voiceEnd = endFrame
    }
    this.voiced = voiced

    const started = !this.speaking && voiced && endFrame - this.voiceStart >= this.minSpeechFrames
    const ended = this.speaking && !voiced && endFrame - this.voiceEnd >= this.minSilenceFrames
    if (started || ended) this.speaking = started
    this.reading = {
      speaking: this.speaking,
      silenceMs: (endFrame - this.voiceEnd) / FRAMES_PER_MS,
      probability,
      levelDb: levelDb(this.window)
    }
    if (started) this.emit('speech-started', this.voiceStart)
    if (ended) this.emit('speech-ended', this.voiceEnd)
  }

  private emit(type: VoiceActivityEvent['type'], frame: number): void {
    this.onEvent?.({ type, atMs: frame / FRAMES_PER_MS })
  }
}

function levelDb(samples: Float32Array): number {
  let energy = 0
  for (const sample of samples) energy += sample * sample
  return Math.max(10 * Math.log10(energy / samples.length), SILENT_LEVEL_DB)
}
