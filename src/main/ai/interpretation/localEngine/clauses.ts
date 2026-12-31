import { speechSeparator } from '@main/ai/localModel'

export type SpokenLanguage = 'zh' | 'en'

/** Includes the space before the word where the language needs one. */
export interface TimedWord {
  readonly text: string
  /** Session time. */
  readonly startMs: number
}

/** A piece of the original that is worth translating. */
export interface Clause {
  readonly text: string
  readonly startMs: number
  readonly endMs: number
}

const SENTENCE_END = /[。！？!?.]$/
const ANY_BREAK = /[。！？!?.，,；;：:、]$/
const WORD_ENDS = /[\p{Script=Han}\p{P}]$/u
const SOUND = /[\p{L}\p{N}]/u
const FILLERS = /(?<![\p{L}\p{N}])(?:u[mh]+|er+m?|hm+|mm+)(?![\p{L}\p{N}])|[嗯呃]/giu
/** In characters for Chinese and in words for English. A single one before a full stop is too little to translate. */
const LIMITS = { zh: { afterBreak: 6, longest: 32 }, en: { afterBreak: 5, longest: 22 } }
const SHORTEST_SENTENCE = 2

const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0

export function spokenLanguage(text: string): SpokenLanguage {
  return count(text, /\p{Script=Han}/gu) > count(text, /[a-z'’]+/gi) ? 'zh' : 'en'
}

export const textOf = (words: readonly TimedWord[]) =>
  words
    .map(({ text }) => text)
    .join('')
    .trim()

/** False for a rest of nothing but "um": there is nothing in it to show or translate. */
export const hasContent = (words: readonly TimedWord[]) => SOUND.test(textOf(words).replace(FILLERS, ''))

/** `growing` means that the last word may continue. */
function isComplete(text: string, growing: boolean): boolean {
  // "3." may become "3.5".
  if (growing && /\d[.,]$/.test(text)) return false
  const language = spokenLanguage(text)
  const size = count(text, language === 'zh' ? /\p{Script=Han}/gu : /[\p{L}\p{N}'’]+/gu)
  return (
    (SENTENCE_END.test(text) && size >= SHORTEST_SENTENCE) ||
    (ANY_BREAK.test(text) && size >= LIMITS[language].afterBreak) ||
    (size >= LIMITS[language].longest && (!growing || WORD_ENDS.test(text)))
  )
}

function toClause(words: readonly TimedWord[]): Clause {
  const spoken = words.filter(({ text }) => SOUND.test(text))
  return { text: textOf(words), startMs: spoken[0].startMs, endMs: spoken.at(-1)!.startMs }
}

/** The words after the first `taken` characters. The last word taken may have grown since, if only by a mark. */
function dropCharacters(words: readonly TimedWord[], taken: number): TimedWord[] {
  let left = taken
  return words.flatMap((word) => {
    const cut = Math.min(left, word.text.length)
    left -= cut
    const text = word.text.slice(cut)
    return cut && !SOUND.test(text) ? [] : [{ ...word, text }]
  })
}

const lengthOf = (words: readonly TimedWord[]) => words.reduce((total, { text }) => total + text.length, 0)

/**
 * Cuts recognised speech into clauses. Recognised text only grows, so a cut is final.
 * The end of a stretch is not the end of a sentence: what is left then waits for the next stretch or for `flush()`.
 */
export class ClauseSplitter {
  /** Left over from earlier stretches. */
  private held: readonly TimedWord[] = []
  /** Characters of the current stretch so far, and how many of them already belong to a clause. */
  private length = 0
  private taken = 0
  private open: readonly TimedWord[] = []

  /** Words after the last clause. */
  get rest(): readonly TimedWord[] {
    return this.open
  }

  /** Takes all words of a stretch, each time it has more. Returns the clauses that became complete. */
  take(words: readonly TimedWord[], stretchEnded: boolean): Clause[] {
    const clauses: Clause[] = []
    const open = [...this.held]
    for (const word of dropCharacters(words, this.taken)) {
      const separator = open.length === this.held.length ? speechSeparator(textOf(open), word.text.trimStart()) : ''
      open.push(separator ? { ...word, text: separator + word.text.trimStart() } : word)
    }
    this.length = lengthOf(words)
    let from = 0
    for (let end = 1; end <= open.length; end++) {
      const piece = open.slice(from, end)
      if (!isComplete(textOf(piece), end === open.length && !stretchEnded)) continue
      if (hasContent(piece)) clauses.push(toClause(piece))
      from = end
    }
    this.open = open.slice(from)
    if (from) {
      this.held = []
      this.taken = this.length - lengthOf(this.open)
    }
    if (stretchEnded) {
      this.held = this.open
      this.length = this.taken = 0
      if (SENTENCE_END.test(textOf(this.open))) clauses.push(...this.flush())
    }
    return clauses
  }

  /** Nobody goes on, so the rest is a clause of its own. */
  flush(): Clause[] {
    const rest = this.open
    this.taken = this.length
    this.held = this.open = []
    return hasContent(rest) ? [toClause(rest)] : []
  }
}
