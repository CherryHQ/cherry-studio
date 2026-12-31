import type { WebContents } from 'electron'

import type { SpeechPcmChunk } from '@shared/ai/voice'

import { createVoiceActivityDetector, type VoiceActivityDetector } from './VoiceActivityDetector'

/** Lower than the detector's default: a message sent during a pause cannot be taken back, a late one can be sent by hand. */
const THRESHOLD = 0.3

export interface DictationActivity {
  readonly heardSpeech: boolean
  /** Audio time since voice was last heard. */
  readonly silenceMs: number
}

interface MonitoredDictation {
  readonly sessionId: string
  readonly detector: Promise<VoiceActivityDetector>
  heardSpeech: boolean
}

/** Listens for pauses in a dictation, whichever recogniser transcribes it. A window has one dictation at a time. */
export class DictationActivityMonitor {
  private readonly dictations = new WeakMap<Pick<WebContents, 'id'>, MonitoredDictation>()

  async detect(owner: Pick<WebContents, 'id'>, sessionId: string, chunk: SpeechPcmChunk): Promise<DictationActivity> {
    let dictation = this.dictations.get(owner)
    if (dictation?.sessionId !== sessionId) {
      dictation = this.monitor(sessionId)
      this.dictations.set(owner, dictation)
    }
    const detector = await dictation.detector
    detector.push(chunk)
    return { heardSpeech: dictation.heardSpeech, silenceMs: detector.reading.silenceMs }
  }

  release(owner: Pick<WebContents, 'id'>, sessionId: string): void {
    if (this.dictations.get(owner)?.sessionId === sessionId) this.dictations.delete(owner)
  }

  private monitor(sessionId: string): MonitoredDictation {
    const dictation: MonitoredDictation = {
      sessionId,
      heardSpeech: false,
      detector: createVoiceActivityDetector({
        threshold: THRESHOLD,
        onEvent: ({ type }) => {
          if (type === 'speech-started') dictation.heardSpeech = true
        }
      })
    }
    return dictation
  }
}

export const dictationActivityMonitor = new DictationActivityMonitor()
