import type { SpeechPcmChunk } from '@shared/ai/voice'

import type { ListeningSource } from '../microphone/ownVoice'

const FRAMES_PER_MS = 16
/** The window holds up to ten seconds of sound back, so chunks can come long after their time. */
const LATEST_CHUNK_MS = 15_000

/** What keeps a session from interpreting its own voice. */
export type OwnVoiceRule = 'keep-listening' | 'silence-microphone' | 'do-not-read'

export function ownVoiceRule(sources: readonly ListeningSource[], headphones: boolean): OwnVoiceRule {
  // Headphones do not help here: system sound is taken before it reaches them.
  if (sources.some((source) => source.kind === 'system-sound' && !source.ownSoundLeftOut)) return 'do-not-read'
  return !headphones && sources.some(({ kind }) => kind === 'microphone') ? 'silence-microphone' : 'keep-listening'
}

/** The session time in which the microphone may hear the voice. */
export class SilentSpans {
  private spans: { readonly fromMs: number; readonly toMs: number }[] = []

  /** Lasts until `end`. */
  begin(fromMs: number): void {
    this.spans = this.spans.filter(({ toMs }) => toMs > fromMs - LATEST_CHUNK_MS)
    this.spans.push({ fromMs, toMs: Infinity })
  }

  end(toMs: number): void {
    this.spans = this.spans.map((span) => (span.toMs === Infinity ? { ...span, toMs } : span))
  }

  clear(): void {
    this.spans = []
  }

  silence(chunk: SpeechPcmChunk): SpeechPcmChunk {
    const { startFrame, samples } = chunk
    let silent: Float32Array | undefined
    for (const { fromMs, toMs } of this.spans) {
      const from = Math.max(0, Math.floor(fromMs * FRAMES_PER_MS) - startFrame)
      const to = Math.min(samples.length, Math.ceil(toMs * FRAMES_PER_MS) - startFrame)
      if (from < to) (silent ??= samples.slice()).fill(0, from, to)
    }
    return silent ? { startFrame, samples: silent } : chunk
  }
}
