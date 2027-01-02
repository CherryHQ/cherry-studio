import { speechSeparator, UNSPACED_SCRIPTS } from '@main/ai/localModel'

/** Includes the space before the word where the language needs one. */
export interface TimedWord {
  readonly text: string
  /** Session time. */
  readonly startMs: number
  /** If the recogniser says so. */
  readonly endMs?: number
}

/** A piece of the original that is worth translating. */
export interface Clause {
  readonly text: string
  readonly startMs: number
  /** Where its last word ends, or begins if nobody knows more. */
  readonly endMs: number
}

const SENTENCE_END = /\p{Sentence_Terminal}$/u
const ANY_BREAK = /\p{Terminal_Punctuation}$/u
const WORD_ENDS = /[\p{Script=Han}\p{P}]$/u
const SOUND = /[\p{L}\p{N}]/u
const FILLERS = /(?<![\p{L}\p{N}])(?:u[mh]+|er+m?|hm+|mm+)(?![\p{L}\p{N}])|[嗯呃]/giu
const WORD = /[\p{L}\p{M}\p{N}'’]+/gu
const SPACED_WORD = new RegExp(`(?:(?![${UNSPACED_SCRIPTS}])[\\p{L}\\p{M}'’])+`, 'gu')
const CHARACTER = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu
const LETTER = /(?=\p{L})[\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/gu
/** An estimate: so many letters of these scripts take as long to say as one Chinese character. */
const LETTERS_PER_SYLLABLE = 2.5
/** Measured with Chinese and English. A single one before a full stop is too little to translate. */
const LIMITS = { characters: { afterBreak: 6, longest: 32 }, words: { afterBreak: 5, longest: 22 } }
const SHORTEST_SENTENCE = 2
/** A word can carry a time shortly before the voice that says it was heard. */
const TURN_TOLERANCE_MS = 120

const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0

/** Counts characters in scripts that put no spaces between words, and words in all others. */
function measure(text: string) {
  const characters = count(text, CHARACTER) + count(text, LETTER) / LETTERS_PER_SYLLABLE
  return characters > count(text, SPACED_WORD)
    ? { size: characters, ...LIMITS.characters }
    : { size: count(text, WORD), ...LIMITS.words }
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
  const { size, afterBreak, longest } = measure(text)
  return (
    (SENTENCE_END.test(text) && size >= SHORTEST_SENTENCE) ||
    (ANY_BREAK.test(text) && size >= afterBreak) ||
    (size >= longest && (!growing || WORD_ENDS.test(text)))
  )
}

function toClause(words: readonly TimedWord[]): Clause {
  const spoken = words.filter(({ text }) => SOUND.test(text))
  const last = spoken.at(-1)!
  return { text: textOf(words), startMs: spoken[0].startMs, endMs: last.endMs ?? last.startMs }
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
  /** The current stretch as it was last seen. */
  private stretch: readonly TimedWord[] = []
  /** Session times from which someone else speaks, as far as later words can still cross them. */
  private turns: number[] = []

  /** Words after the last clause. */
  get rest(): readonly TimedWord[] {
    return this.open
  }

  /** Takes all words of a stretch, each time it has more. Returns the clauses that became complete. */
  take(words: readonly TimedWord[], stretchEnded: boolean): Clause[] {
    this.stretch = stretchEnded ? [] : words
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
      const growing = end === open.length && !stretchEnded
      if (!isComplete(textOf(piece), growing) && !this.turnsBetween(open[end - 1], open[end])) continue
      if (hasContent(piece)) clauses.push(toClause(piece))
      from = end
    }
    this.open = open.slice(from)
    // A turn can end a clause among the words that were held, and then nothing of the new ones is taken.
    if (from > this.held.length) this.taken = this.length - lengthOf(this.open)
    this.held = this.held.slice(from)
    if (this.open.length) this.turns = this.turns.filter((atMs) => atMs > this.open[0].startMs)
    if (stretchEnded) {
      this.held = this.open
      this.length = this.taken = 0
      if (SENTENCE_END.test(textOf(this.open))) clauses.push(...this.flush())
    }
    return clauses
  }

  /** Someone else speaks from here on. The clause before ends with the last word said earlier. */
  beginTurn(atMs: number): Clause[] {
    this.turns.push(atMs - TURN_TOLERANCE_MS)
    return this.take(this.stretch, false)
  }

  /** For speech that does not continue the present stretch. */
  successor(): ClauseSplitter {
    const next = new ClauseSplitter()
    next.turns = this.turns
    return next
  }

  /** Nobody goes on, so the rest is a clause of its own. */
  flush(): Clause[] {
    const rest = this.open
    this.taken = this.length
    this.held = this.open = []
    return hasContent(rest) ? [toClause(rest)] : []
  }

  private turnsBetween(before: TimedWord, after?: TimedWord): boolean {
    return after !== undefined && this.turns.some((atMs) => before.startMs < atMs && after.startMs >= atMs)
  }
}
