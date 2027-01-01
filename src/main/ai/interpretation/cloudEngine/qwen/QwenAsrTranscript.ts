import type { Utterance, UtteranceWord } from '../cloudLink'
import type { QwenAsrSentence, QwenAsrWord } from './qwenAsrEvents'
import { fromQwenLanguage } from './qwenAsrLanguages'

/** Turns the sentences of one connection into utterances. What was once fixed stays, whatever the service says later. */
export class QwenAsrTranscript {
  /** The fixed words of sentences that are still open. */
  private readonly fixed = new Map<number, readonly UtteranceWord[]>()
  private lastEnded = 0

  constructor(private readonly publish: (utterance: Utterance) => void) {}

  apply(sentence: QwenAsrSentence): void {
    const { sentence_id: id, begin_time: startMs, end_time: endMs, language } = sentence
    // Sentences are numbered in their order, so this one came late.
    if (id <= this.lastEnded) return
    const isEnd = !!sentence.sentence_end
    const words = this.keepFixed(id, toWords(sentence, isEnd))
    if (isEnd) {
      this.fixed.delete(id)
      this.lastEnded = id
    }
    this.publish({
      id: `${id}`,
      startMs,
      ...(isEnd && { endMs: endMs ?? words.at(-1)?.endMs ?? startMs }),
      language: isEnd ? fromQwenLanguage(language) : undefined,
      original: words
        .map(({ text }) => text)
        .join('')
        .trim(),
      originalState: isEnd ? 'complete' : 'open',
      words,
      translation: '',
      translationState: 'complete'
    })
  }

  private keepFixed(id: number, words: readonly UtteranceWord[]): readonly UtteranceWord[] {
    const before = this.fixed.get(id) ?? []
    const keptUntilMs = before.at(-1)?.endMs
    // Times can move a little between two updates, so the middle of a word decides.
    const isNew = ({ startMs, endMs }: UtteranceWord) =>
      keptUntilMs === undefined || (startMs + endMs) / 2 > keptUntilMs
    const all = [...before, ...words.filter(isNew)]
    const open = all.findIndex(({ fixed }) => !fixed)
    this.fixed.set(id, open < 0 ? all : all.slice(0, open))
    return all
  }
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
