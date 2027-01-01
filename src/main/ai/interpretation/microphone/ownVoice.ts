import type { SpeechPcmChunk } from '@shared/ai/voice'

/** Something that a session listens to. */
export type ListeningSource =
  | { readonly kind: 'microphone' }
  /** `ownSoundLeftOut` only if its capture is known to leave out everything that Cherry Studio plays. */
  | { readonly kind: 'system-sound'; readonly ownSoundLeftOut: boolean }

/** Keeps translations that are read aloud out of the microphone. */
export interface OwnVoice {
  /** The same chunk if it has nothing of the voice in it, otherwise one with silence there. */
  silence(chunk: SpeechPcmChunk): SpeechPcmChunk
  /** Called for everything that was heard without the voice. Without a detector, nobody seems to speak. */
  heard(untilMs: number, speaking: boolean): void
}
