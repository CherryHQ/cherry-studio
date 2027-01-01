import type { SpeechPcmChunk } from '@shared/ai/voice'

const FRAMES_PER_MS = 16
/** The echo of a call in the room, and the time after which a detector stops to report speech. */
const COMPUTER_FADES_FRAMES = 800 * FRAMES_PER_MS
/** As long as a voice that reads aloud waits for a pause. */
const PAUSE_FRAMES = 1_000 * FRAMES_PER_MS

/**
 * Notices when a translation that is read aloud silences the microphone while somebody in the room is speaking.
 * Loudspeakers bring a call into the room as well, so only speech while the computer is quiet counts as the room's.
 */
export class CutOffSpeech {
  private speaking = false
  /** How long the room was heard without speech. */
  private quietFrames = 0
  private computerUntil = 0
  private missed?: { readonly fromFrame: number; toFrame: number }

  reset(): void {
    this.speaking = false
    this.quietFrames = 0
    this.computerUntil = 0
    this.missed = undefined
  }

  computerPlayed({ startFrame, samples }: SpeechPcmChunk): void {
    this.computerUntil = startFrame + samples.length
  }

  /** What a detector heard in sound that the microphone is part of. */
  heard({ startFrame, samples }: SpeechPcmChunk, speaking: boolean): void {
    // While it cannot be told who speaks, the last answer holds.
    if (startFrame + samples.length - this.computerUntil < COMPUTER_FADES_FRAMES) return
    this.quietFrames = speaking ? 0 : this.quietFrames + samples.length
    if (speaking) this.speaking = true
    else if (this.quietFrames >= PAUSE_FRAMES) this.speaking = false
  }

  silenced({ startFrame, samples }: SpeechPcmChunk): void {
    const toFrame = startFrame + samples.length
    if (this.missed) this.missed.toFrame = toFrame
    else if (this.speaking) this.missed = { fromFrame: startFrame, toFrame }
  }

  /** The microphone is heard again, or nobody listens any more. Returns what was missed since the last call. */
  take(): { readonly fromFrame: number; readonly toFrame: number } | undefined {
    const { missed } = this
    this.missed = undefined
    return missed
  }
}
