import type { CaptionSegment, CaptionText, InterpretationDirection, InterpretationGap } from '@shared/ai/interpretation'

import type { InterpretationEngineRequest } from '../engineTypes'
import { type Clause, hasContent, textOf, type TimedWord } from './clauses'
import { type ClauseTranslator, type TranslationJob, TranslationQueue } from './TranslationQueue'

const EMPTY = { settled: '', tentative: '' }

interface CaptionJob extends TranslationJob {
  readonly segment: CaptionSegment
}

/**
 * Turns the clauses of one run into captions, one segment for each, and has them translated. Languages are BCP 47 tags.
 * Speech in a language that no direction begins with is its own translation.
 */
export class CaptionWriter {
  /** For clauses that are closed from now on. */
  directions: readonly InterpretationDirection[]
  private readonly emit: InterpretationEngineRequest['emit']
  private readonly translations: TranslationQueue<CaptionJob>
  private clauses = 0
  /** The caption of the words after the last clause. */
  private open?: CaptionSegment

  constructor(
    { directions, emit, signal }: Pick<InterpretationEngineRequest, 'directions' | 'emit' | 'signal'>,
    translator: ClauseTranslator,
    /** Translation is over. Its clauses are already reported as gaps, and so are those that follow. */
    failed: (error: unknown) => void
  ) {
    this.directions = directions
    this.emit = emit
    this.translations = new TranslationQueue(
      translator,
      {
        translated: ({ segment }, text) => this.complete(segment, text),
        skipped: ({ segment }) => {
          this.complete(segment, '')
          this.reportGap(segment.startMs, segment.endMs!, 'not-translated')
        },
        failed
      },
      signal
    )
  }

  /**
   * Shows the words after the last clause. The last `changing` ones may still become others, or go to another caption:
   * count all of them until the language is certain, and close clauses only then.
   */
  show(words: readonly TimedWord[], changing: number, language: string): void {
    if (!hasContent(words)) return
    const text = textOf(words)
    const tentative = textOf(words.slice(words.length - changing))
    const settled = text.slice(0, text.length - tentative.length)
    if (this.open?.source.settled === settled && this.open.source.tentative === tentative) return
    this.open = this.revise(this.open, {
      startMs: words[0].startMs,
      source: { lang: language, settled, tentative },
      translation: { lang: this.directionFrom(language)?.target ?? language, ...EMPTY }
    })
  }

  /** Ends the caption that is shown with this clause, and has it translated. */
  close({ text, startMs, endMs }: Clause, language: string): void {
    const direction = this.directionFrom(language)
    const source = { lang: language, settled: text, tentative: '' }
    const translation: CaptionText = direction ? { lang: direction.target, ...EMPTY } : source
    const segment = this.revise(this.open, { startMs, endMs, source, translation, final: !direction })
    this.open = undefined
    if (direction) this.translations.add({ text, direction, segment })
  }

  reportGap(fromMs: number, toMs: number, reason: InterpretationGap['reason']): void {
    this.emit({ type: 'gap', gap: { fromMs: Math.round(fromMs), toMs: Math.round(toMs), reason } })
  }

  /** Resolves when every clause has its translation, or a gap instead. */
  idle(): Promise<void> {
    return this.translations.idle()
  }

  /** Nothing more will be translated: clauses that still wait become gaps. */
  giveUp(): void {
    this.translations.giveUp()
  }

  private complete(segment: CaptionSegment, translation: string): void {
    this.revise(segment, {
      ...segment,
      final: true,
      translation: { ...segment.translation, settled: translation }
    })
  }

  private revise(
    previous: CaptionSegment | undefined,
    next: Omit<CaptionSegment, 'id' | 'revision' | 'final'> & { readonly final?: boolean }
  ): CaptionSegment {
    const segment: CaptionSegment = {
      final: false,
      ...next,
      id: previous?.id ?? `clause-${++this.clauses}`,
      revision: (previous?.revision ?? 0) + 1
    }
    this.emit({ type: 'segment', segment })
    return segment
  }

  private directionFrom(language: string): InterpretationDirection | undefined {
    return this.directions.find(({ source }) => source === language)
  }
}
