export type PcmSampleRate = 8000 | 16000 | 24000 | 44100 | 48000

export interface PcmFormat {
  readonly sampleRate: PcmSampleRate
  readonly channels: 1 | 2
  readonly bitDepth: 16
}

export type AudioEncoding = 'pcm16' | 'wav' | 'mp3' | 'opus' | 'ogg'

export interface AudioChunk {
  readonly data: Uint8Array
  readonly encoding: AudioEncoding
  readonly pcmFormat?: PcmFormat
  readonly sampleRate?: number
}

/**
 * Abstract audio playback destination shared by streaming TTS and S2S Realtime WebSocket sessions.
 * Native/platform layers implement this sink to provide ring-buffered PCM output with instant flush and gain control.
 */
export interface AudioOutputSink {
  write(chunk: AudioChunk): Promise<void> | void
  /** Immediately silences queued and active playback (barge-in). */
  flush(): Promise<void> | void
  /** Scales playback gain between 0 and 1. */
  setGain?(gain: number): void
  /** Signals no further chunks will arrive for the current utterance and waits for drain. */
  finish?(): Promise<void> | void
  /** Elapsed playback duration in milliseconds for the active utterance. */
  getPlayedDurationMs?(): number
}
