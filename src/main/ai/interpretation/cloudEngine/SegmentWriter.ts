import type { InterpretationDirection } from '@shared/ai/interpretation'

import type { InterpretationEngineEvent } from '../engineTypes'
import type { TextState, Utterance } from './cloudLink'

interface Shown {
  readonly revision: number
  readonly original: string
  readonly translation: string
  readonly ended: boolean
}

/** Turns utterances into caption segments. Text only grows until the last revision, which may correct it. */
export class SegmentWriter {
  private readonly open = new Map<string, Shown>()

  constructor(private readonly emit: (event: InterpretationEngineEvent) => void) {}

  write(utterance: Utterance, direction: InterpretationDirection): void {
    const { id, originalState, translationState } = utterance
    const final = originalState !== 'open' && translationState !== 'open'
    const before = this.open.get(id)
    const original = keep(before?.original, utterance.original, final)
    const translation = keep(before?.translation, utterance.translation, final)
    const ended = utterance.endMs !== undefined
    const grew = original !== (before?.original ?? '') || translation !== (before?.translation ?? '')
    if (grew || (before && (final || ended !== before.ended))) {
      const revision = (before?.revision ?? 0) + 1
      this.open.set(id, { revision, original, translation, ended })
      this.emit({
        type: 'segment',
        segment: {
          id,
          revision,
          final,
          startMs: Math.round(utterance.startMs),
          ...(utterance.endMs !== undefined && { endMs: Math.round(utterance.endMs) }),
          ...(utterance.speaker && { speaker: { id: utterance.speaker, match: 'none' } }),
          source: { lang: utterance.language ?? direction.source, settled: original, tentative: '' },
          translation: { lang: direction.target, settled: translation, tentative: '' }
        }
      })
    }
    if (!final) return
    this.open.delete(id)
    this.reportGap(utterance, originalState, translationState)
  }

  private reportGap(utterance: Utterance, original: TextState, translation: TextState): void {
    const missing = original === 'failed' ? 'not-recognized' : 'not-translated'
    // Without any original there was nothing to translate, like a cough that sounded like speech.
    if (original !== 'failed' && (translation !== 'failed' || !utterance.original)) return
    const fromMs = Math.round(utterance.startMs)
    const toMs = Math.round(utterance.endMs ?? utterance.startMs)
    if (toMs > fromMs) this.emit({ type: 'gap', gap: { fromMs, toMs, reason: missing } })
  }
}

/** Until the end, a completed text that differs from what is shown has to wait. */
const keep = (shown = '', next: string, final: boolean) => (final || next.startsWith(shown) ? next : shown)
