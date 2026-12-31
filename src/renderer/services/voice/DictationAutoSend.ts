import { loggerService } from '@logger'
import type { SpeechPcmChunk } from '@shared/ai/voice'

const logger = loggerService.withContext('DictationAutoSend')

export const AUTO_SEND_SILENCE_MS = { min: 1_000, max: 5_000, step: 500 } as const
/** Shorter pauses are part of normal speech, so announcing them would only flicker. */
const NOTICE_AFTER_MS = 500

interface DictationAutoSendOptions {
  readonly silenceMs: number
  detect(chunk: SpeechPcmChunk): Promise<{ readonly heardSpeech: boolean; readonly silenceMs: number }>
  /** Whether the draft is still what it was when the dictation started. */
  isDraftUntouched(): boolean
  onPendingChange(): void
  /** The speaker has stopped for long enough. Called at most once. */
  onSilence(): void
}

/** Decides when a dictation has ended by itself. Any doubt leaves the dictation to the user. */
export class DictationAutoSend {
  private closed = false
  private quiet = false

  constructor(private readonly options: DictationAutoSendOptions) {}

  /** The message is about to be sent unless the user speaks, types or stops the dictation. */
  get pending(): boolean {
    return this.quiet
  }

  async listen(chunk: SpeechPcmChunk): Promise<void> {
    if (this.closed) return
    try {
      const { heardSpeech, silenceMs } = await this.options.detect(chunk)
      if (this.closed) return
      const quiet = heardSpeech && silenceMs >= NOTICE_AFTER_MS
      if (quiet && !this.options.isDraftUntouched()) return this.close()
      this.setQuiet(quiet)
      if (!quiet || silenceMs < this.options.silenceMs) return
      this.closed = true
      this.options.onSilence()
    } catch (error) {
      if (this.closed) return
      logger.warn('Pause detection failed; the dictation goes on without automatic sending', { error })
      this.close()
    }
  }

  close(): void {
    this.closed = true
    this.setQuiet(false)
  }

  private setQuiet(quiet: boolean): void {
    if (this.quiet === quiet) return
    this.quiet = quiet
    this.options.onPendingChange()
  }
}

export function clampAutoSendSilence(ms: number): number {
  return Math.min(AUTO_SEND_SILENCE_MS.max, Math.max(AUTO_SEND_SILENCE_MS.min, ms))
}
