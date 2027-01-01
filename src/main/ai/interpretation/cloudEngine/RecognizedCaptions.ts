import { CaptionWriter } from '../captions/CaptionWriter'
import { type Clause, ClauseSplitter, hasContent } from '../captions/clauses'
import type { ClauseTranslator } from '../captions/TranslationQueue'
import type { InterpretationEngineRequest } from '../engineTypes'
import { isDone, type Utterance } from './cloudLink'
import { languageByScript, likelyLanguage } from './scriptLanguage'
import { closest } from './UtteranceRouter'

interface Sentence {
  readonly id: string
  readonly splitter: ClauseSplitter
  /** Once it is certain it stays, because clauses may already be with the translator. */
  language?: string
}

/** Turns what a recogniser heard during one stretch into captions, which somebody else translates. */
export class RecognizedCaptions {
  private readonly captions: CaptionWriter
  private readonly languages: readonly [string, string]
  private sentence?: Sentence
  private isShown = false

  constructor(
    /** Keeps IDs apart from those of other stretches. */
    name: string,
    { directions, emit, signal }: Pick<InterpretationEngineRequest, 'directions' | 'emit' | 'signal'>,
    translator: ClauseTranslator,
    failed: (error: unknown) => void
  ) {
    const [first, second] = directions
    this.languages = [first.source, second?.source ?? first.target]
    const named: typeof emit = (event) =>
      emit(
        event.type === 'segment'
          ? { ...event, segment: { ...event.segment, id: `${name}.${event.segment.id}` } }
          : event
      )
    this.captions = new CaptionWriter({ directions, emit: named, signal }, translator, failed)
  }

  /** Sentences follow one after another. Only fixed words are translated. */
  receive(utterance: Utterance): void {
    if (this.sentence?.id !== utterance.id) this.sentence = { id: utterance.id, splitter: new ClauseSplitter() }
    const { splitter } = this.sentence
    const isOver = isDone(utterance)
    const words = (utterance.words ?? []).map((word) => ({
      ...word,
      startMs: Math.round(word.startMs),
      endMs: Math.round(word.endMs)
    }))
    const language = (this.sentence.language ??= this.languageOf(utterance))
    if (!language) {
      this.show(words, words.length, likelyLanguage(utterance.original, this.languages))
      return
    }
    const certain = isOver ? words : words.filter(({ fixed }) => fixed)
    for (const clause of splitter.take(certain, isOver)) this.close(clause, language)
    if (isOver) return this.end(utterance, language)
    const { rest } = splitter
    const changing = words.length - certain.length
    // The last fixed word may still get its mark.
    this.show([...rest, ...words.slice(certain.length)], changing + Math.min(rest.length, 1), language)
  }

  /** Resolves when every clause has its translation, or a gap instead. */
  idle(): Promise<void> {
    return this.captions.idle()
  }

  /** Nothing more will be translated: clauses that still wait become gaps. */
  giveUp(): void {
    this.captions.giveUp()
  }

  private end({ startMs, endMs = startMs }: Utterance, language: string): void {
    for (const clause of this.sentence!.splitter.flush()) this.close(clause, language)
    this.sentence = undefined
    // It was only a noise, or the next connection hears it again. Nobody translates an undetermined language.
    if (this.isShown) this.close({ text: '', startMs: Math.round(startMs), endMs: Math.round(endMs) }, 'und')
  }

  private show(...[words, changing, language]: Parameters<CaptionWriter['show']>): void {
    this.isShown ||= hasContent(words)
    this.captions.show(words, changing, language)
  }

  private close(clause: Clause, language: string): void {
    this.isShown = false
    this.captions.close(clause, language)
  }

  /** The service names it at the end. Before that, and if it is not sure, the letters tell most pairs apart. */
  private languageOf(utterance: Utterance): string | undefined {
    const { language, original } = utterance
    if (language) return closest(language, ...this.languages) ?? language
    const byScript = languageByScript(original, this.languages)
    return byScript ?? (isDone(utterance) ? likelyLanguage(original, this.languages) : undefined)
  }
}
