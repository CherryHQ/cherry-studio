import { textOf, type Utterance, type UtteranceWord } from '../cloudLink'
import type { QwenAsrSentence, QwenAsrWord } from './qwenAsrEvents'
import { fromQwenLanguage } from './qwenAsrLanguages'

const MARKS = /\p{P}+$/u

/**
 * Turns the sentences of one connection into utterances, one after another. What was once fixed stays, whatever the
 * service says later.
 */
export class QwenAsrTranscript {
  private open?: Utterance
  /** Sentences are numbered in their order, so what comes with a lower number is late. */
  private next = 0

  constructor(private readonly publish: (utterance: Utterance) => void) {}

  apply(sentence: QwenAsrSentence): void {
    const { sentence_id: number, begin_time: startMs, end_time: endMs, language } = sentence
    if (number < this.next) return
    if (number > this.next) this.leaveOpen()
    const isEnd = !!sentence.sentence_end
    const words = keepFixed(this.open?.words ?? [], toWords(sentence, isEnd))
    const utterance: Utterance = {
      id: `${number}`,
      startMs,
      ...(isEnd && { endMs: endMs ?? endOf(words, startMs) }),
      language: isEnd ? fromQwenLanguage(language) : undefined,
      original: textOf(words),
      originalState: isEnd ? 'complete' : 'open',
      words,
      translation: '',
      translationState: 'complete'
    }
    this.open = isEnd ? undefined : utterance
    this.next = isEnd ? number + 1 : number
    this.publish(utterance)
  }

  /** The service went on to the next sentence without an end to this one. */
  private leaveOpen(): void {
    if (!this.open) return
    const { words = [], startMs } = this.open
    this.publish({ ...this.open, endMs: endOf(words, startMs), originalState: 'complete' })
    this.open = undefined
  }
}

const endOf = (words: readonly UtteranceWord[], startMs: number) => words.at(-1)?.endMs ?? startMs

/** Only the mark after the last fixed word can still come. */
function keepFixed(before: readonly UtteranceWord[], words: readonly UtteranceWord[]): readonly UtteranceWord[] {
  const kept = before.filter(({ fixed }) => fixed)
  const last = kept.pop()
  if (!last) return words
  // Times can move a little between two updates, so the middle of a word decides.
  const isNew = ({ startMs, endMs }: UtteranceWord) => (startMs + endMs) / 2 > last.endMs
  const [marks = ''] = MARKS.exec(words.findLast((word) => !isNew(word))?.text ?? '') ?? []
  return [...kept, MARKS.test(last.text) ? last : { ...last, text: last.text + marks }, ...words.filter(isNew)]
}

/**
 * The text of the sentence is right, and the words only say when. So the text is cut where the words end, and each
 * piece has the space before its word and the marks after it. A word that is not in the text belongs to the next one.
 */
function toWords({ text, words, begin_time, end_time }: QwenAsrSentence, isEnd: boolean): UtteranceWord[] {
  const pieces: UtteranceWord[] = []
  let at = 0
  let startMs: number | undefined
  let fixed = true
  for (const word of words ?? []) {
    startMs ??= word.begin_time
    fixed &&= isEnd || !!word.fixed
    const end = endOfWord(text, at, word)
    if (end === undefined) continue
    pieces.push({ text: text.slice(at, end), startMs, endMs: Math.max(startMs, word.end_time ?? startMs), fixed })
    at = end
    startMs = undefined
  }
  const rest = text.slice(at)
  if (!rest.trim()) return pieces
  const last = pieces.pop()
  // Without any words, the whole text is one.
  if (!last) return [{ text, startMs: begin_time, endMs: end_time ?? begin_time, fixed: isEnd }]
  return [...pieces, { ...last, text: last.text + rest, fixed: isEnd }]
}

function endOfWord(text: string, from: number, { text: word, punctuation }: QwenAsrWord): number | undefined {
  const letters = word.trim()
  const start = letters ? text.indexOf(letters, from) : -1
  if (start < 0) return undefined
  const end = start + letters.length
  const mark = punctuation?.trim()
  return mark && text.startsWith(mark, end) ? end + mark.length : end
}
